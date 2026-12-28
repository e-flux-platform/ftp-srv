const _ = require("lodash");
const net = require("net");
const tls = require("tls");
const ip = require("ip");
const Promise = require("bluebird");

const Connector = require("./base");
const errors = require("../errors");

const CONNECT_TIMEOUT = 30 * 1000;

class Passive extends Connector {
  constructor(connection) {
    super(connection);
    this.type = "passive";
  }

  waitForConnection({ timeout = 5000, delay = 50 } = {}) {
    if (!this.dataServer)
      return Promise.reject(
        new errors.ConnectorError("Passive server not setup")
      );

    const deadline = Date.now() + timeout;
    const checkSocket = () => {
      if (this.dataServer && this.dataSocket && this.dataSocket.connected) {
        return Promise.resolve(this.dataSocket);
      }
      if (Date.now() >= deadline) {
        return Promise.reject(new Promise.TimeoutError("operation timed out"));
      }
      return Promise.resolve()
        .delay(delay)
        .then(() => checkSocket());
    };

    return checkSocket();
  }

  // Whether a data connection may come from this address. By default it has to be the address of the control
  // connection, or anyone who finds the port first gets the transfer. `pasv_peer_check` can be a function for the
  // setups where one client shows up with several addresses, or false. Only `true` from the function lets a
  // connection in, so one that answers with a promise lets none in. Only `false` turns the check off: an empty value
  // from a configuration leaves it on.
  allows(remoteAddress) {
    const check = _.get(this.server, "options.pasv_peer_check", true);
    if (check === false) return true;
    try {
      const controlAddress = this.connection.commandSocket.remoteAddress;
      if (typeof check === "function") return check(controlAddress, remoteAddress) === true;
      return ip.isEqual(controlAddress, remoteAddress);
    } catch (err) {
      this.log.error(err, "Could not compare the addresses of a data connection");
      return false;
    }
  }

  setupServer() {
    this.closeServer();
    return this.server.getNextPasvPort().then((port) => {
      this.dataSocket = null;
      let idleServerTimeout;
      let admitted = false;
      const dataTimeout = _.get(this.server, "options.data_timeout", 0);

      // Runs for the TCP connection, before a TLS handshake. A connection that is not let in is dropped without a
      // word to the client on the control connection, which goes on waiting for its own.
      const admit = (socket) => {
        if (admitted || !this.allows(socket.remoteAddress)) {
          this.log.warn(
            {
              pasv_connection: socket.remoteAddress,
              cmd_connection: this.connection.commandSocket.remoteAddress,
            },
            "Data connection refused"
          );
          socket.destroy();
          return;
        }
        admitted = true;
        // The listener has its one connection, so the port is free for the next PASV from here on.
        dataServer.close();
      };

      const connectionHandler = (socket) => {
        if (socket.destroyed) return;
        clearTimeout(idleServerTimeout);
        if (dataTimeout > 0) {
          socket.setTimeout(dataTimeout, () =>
            socket.destroy(new Error("Data connection timed out"))
          );
        }

        this.log.trace(
          { port, remoteAddress: socket.remoteAddress },
          "Passive connection fulfilled."
        );

        this.dataSocket = socket;
        this.dataSocket.on(
          "error",
          (err) =>
            this.server &&
            this.server.emit("client-error", {
              connection: this.connection,
              context: "dataSocket",
              error: err,
            })
        );
        this.dataSocket.once("close", () => this.closeServer());

        if (!this.connection.secure) {
          this.dataSocket.connected = true;
        }
      };

      const serverOptions = Object.assign(
        {},
        this.connection.secure ? this.server.options.tls : {},
        { pauseOnConnect: true }
      );
      const dataServer = (this.connection.secure ? tls : net).createServer(
        serverOptions
      );
      dataServer.on("connection", admit);
      dataServer.on(
        this.connection.secure ? "secureConnection" : "connection",
        connectionHandler
      );
      this.dataServer = dataServer;

      this.dataServer.on(
        "error",
        (err) =>
          this.server &&
          this.server.emit("client-error", {
            connection: this.connection,
            context: "dataServer",
            error: err,
          })
      );
      // Fires once the listener is closed and its connection has ended, which can be after this connector was set up
      // again.
      dataServer.once("close", () => {
        this.log.trace("Passive server closed");
        if (!this.dataServer || this.dataServer === dataServer) this.end();
      });

      if (this.connection.secure) {
        this.dataServer.on("secureConnection", (socket) => {
          socket.connected = true;
        });
      }

      return new Promise((resolve, reject) => {
        // Another connection can take the port between the search for it and this listen.
        const failed = () => {
          if (this.dataServer === dataServer) this.dataServer = null;
          reject(new errors.ConnectorError("Unable to listen on a passive port", 425));
        };
        dataServer.once("error", failed);
        dataServer.listen(port, this.server.url.hostname, () => {
          dataServer.removeListener("error", failed);
          idleServerTimeout = setTimeout(
            () => this.closeServer(),
            CONNECT_TIMEOUT
          );

          this.log.debug({ port }, "Passive connection listening");
          resolve(dataServer);
        });
      });
    });
  }
}
module.exports = Passive;
