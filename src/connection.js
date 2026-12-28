const _ = require("lodash");
const uuid = require("uuid");
const Promise = require("bluebird");
const EventEmitter = require("events");

const BaseConnector = require("./connector/base");
const FileSystem = require("./fs");
const Commands = require("./commands");
const errors = require("./errors");
const DEFAULT_MESSAGE = require("./messages");

// How long a client gets to take the reply that closes its connection.
const CLOSE_TIMEOUT = 5000;

class FtpConnection extends EventEmitter {
  constructor(server, options) {
    super();
    this.server = server;
    this.id = uuid.v4();
    this.log = options.log.child({ id: this.id, ip: this.ip });
    this.commands = new Commands(this);
    this.transferType = "binary";
    this.encoding = "utf8";
    this.bufferSize = false;
    this._restByteCount = 0;
    this._secure = false;

    this.connector = new BaseConnector(this);

    this._buffer = "";
    this._running = 0;
    this._closed = false;
    this._loggingIn = false;
    this.commandSocket = options.socket;
    this.commandSocket.on("error", (err) => {
      this.log.error(err, "Client error");
      this.server.emit("client-error", {
        connection: this,
        context: "commandSocket",
        error: err,
      });
    });
    this.commandSocket.on("data", this._handleData.bind(this));
    this.commandSocket.on("close", () => {
      this._closed = true;
      clearTimeout(this._loginTimer);
      clearTimeout(this._idleTimer);
      if (this.connector) this.connector.end();
      if (this.commandSocket && !this.commandSocket.destroyed)
        this.commandSocket.destroy();
    });

    const loginTimeout = _.get(this.server, "options.login_timeout", 0);
    if (loginTimeout > 0) {
      this._loginTimer = setTimeout(() => {
        if (!this.authenticated) this.close(421, "Timeout");
      }, loginTimeout);
    }
    this._restartIdleTimer();
  }

  _handleData(data) {
    if (this._closed) return;
    const lines = (this._buffer + data.toString(this.encoding)).split("\r\n");
    this._buffer = lines.pop();

    const maxLineLength = _.get(this.server, "options.max_line_length", 0);
    if (
      maxLineLength > 0 &&
      lines.concat(this._buffer).some((line) => line.length > maxLineLength)
    ) {
      this._buffer = "";
      return this.close(500, "Line too long");
    }

    const messages = _.compact(lines);
    if (!messages.length) return;
    this.log.trace(messages);
    let upgraded = false;
    return Promise.mapSeries(messages, (message) => {
      // A command that closed the connection, such as a failed login, drops the ones that came with it.
      if (this._closed || upgraded) return;
      const clear = !this.secure;
      this._running++;
      clearTimeout(this._idleTimer);
      return Promise.try(() => this.commands.handle(message)).finally(() => {
        // What came in the clear behind AUTH TLS is no part of the encrypted session: neither the commands that
        // followed it nor the start of a line.
        if (clear && this.secure) {
          upgraded = true;
          this._buffer = "";
        }
        this._running--;
        if (this._running === 0) this._restartIdleTimer();
      });
    });
  }

  // The `timeout` option counts the time without a command running, so a transfer can take as long as it needs.
  // A draining server allows a shorter time: enough for a client to quit after its transfer, or to start the one
  // it logged in for.
  _restartIdleTimer() {
    clearTimeout(this._idleTimer);
    if (this._closed || this._running > 0) return;
    if (this.server.draining) {
      this._idleTimer = setTimeout(
        () => this.close(421, "Service closing"),
        this.server.drainIdle
      );
      return;
    }
    const timeout = _.get(this.server, "options.timeout", 0);
    if (timeout > 0) {
      this._idleTimer = setTimeout(() => this.close(421, "Timeout"), timeout);
    }
  }

  get ip() {
    try {
      return this.commandSocket ? this.commandSocket.remoteAddress : undefined;
    } catch (ex) {
      return null;
    }
  }

  get restByteCount() {
    return this._restByteCount > 0 ? this._restByteCount : undefined;
  }
  set restByteCount(rbc) {
    this._restByteCount = rbc;
  }

  get secure() {
    return this.server.isTLS || this._secure;
  }
  set secure(sec) {
    this._secure = sec;
  }

  close(code = 421, message = "Closing connection") {
    this._closed = true;
    const destroy = () => this.commandSocket && this.commandSocket.destroy();
    // A client that does not read never takes the reply, and would keep its connection.
    const timer = setTimeout(destroy, CLOSE_TIMEOUT);
    return Promise.resolve(code)
      .then((_code) => _code && this.reply(_code, message))
      .finally(() => {
        clearTimeout(timer);
        destroy();
      });
  }

  login(username, password) {
    this._loggingIn = true;
    return Promise.try(() => {
      const loginListeners = this.server.listeners("login");
      if (!loginListeners || !loginListeners.length) {
        if (!this.server.options.anonymous)
          throw new errors.GeneralError('No "login" listener setup', 500);
      } else {
        return this.server.emitPromise("login", {
          connection: this,
          username,
          password,
        });
      }
    }).then(({ root, cwd, fs, blacklist = [], whitelist = [] } = {}) => {
      this.authenticated = true;
      this.commands.blacklist = _.concat(this.commands.blacklist, blacklist);
      this.commands.whitelist = _.concat(this.commands.whitelist, whitelist);
      this.fs = fs || new FileSystem(this, { root, cwd });
    }).finally(() => {
      this._loggingIn = false;
    });
  }

  reply(options = {}, ...letters) {
    const satisfyParameters = () => {
      if (typeof options === "number") options = { code: options }; // allow passing in code as first param
      if (!Array.isArray(letters)) letters = [letters];
      if (!letters.length) letters = [{}];
      return Promise.map(letters, (promise, index) => {
        return Promise.resolve(promise).then((letter) => {
          if (!letter) letter = {};
          else if (typeof letter === "string") letter = { message: letter }; // allow passing in message as first param

          if (!letter.socket)
            letter.socket = options.socket
              ? options.socket
              : this.commandSocket;
          if (!options.useEmptyMessage) {
            if (!letter.message)
              letter.message =
                DEFAULT_MESSAGE[options.code] || "No information";
            if (!letter.encoding) letter.encoding = this.encoding;
          }
          return Promise.resolve(letter.message) // allow passing in a promise as a message
            .then((message) => {
              if (!options.useEmptyMessage) {
                const seperator = !options.hasOwnProperty("eol")
                  ? letters.length - 1 === index
                    ? " "
                    : "-"
                  : options.eol
                  ? " "
                  : "-";
                message = !letter.raw
                  ? _.compact([letter.code || options.code, message]).join(
                      seperator
                    )
                  : message;
                letter.message = message;
              } else {
                letter.message = "";
              }
              return letter;
            });
        });
      });
    };

    const processLetter = (letter) => {
      return new Promise((resolve, reject) => {
        if (letter.socket && letter.socket.writable) {
          this.log.trace(
            {
              port: letter.socket.address().port,
              encoding: letter.encoding,
              message: letter.message,
            },
            "Reply"
          );
          letter.socket.write(
            letter.message + "\r\n",
            letter.encoding,
            (err) => {
              if (err) {
                this.log.error(err);
                return reject(err);
              }
              resolve();
            }
          );
        } else {
          this.log.trace(
            { message: letter.message },
            "Could not write message"
          );
          reject(new errors.SocketError("Socket not writable"));
        }
      });
    };

    return satisfyParameters()
      .then((satisfiedLetters) =>
        Promise.mapSeries(satisfiedLetters, (letter, index) => {
          return processLetter(letter, index);
        })
      )
      .catch((err) => {
        this.log.error(err);
      });
  }
}
module.exports = FtpConnection;
