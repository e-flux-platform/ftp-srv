const _ = require('lodash');
const Promise = require('bluebird');
const nodeUrl = require('url');
const buyan = require('bunyan');
const net = require('net');
const tls = require('tls');
const EventEmitter = require('events');

const Connection = require('./connection');
const {getNextPortFactory} = require('./helpers/find-port');

class FtpServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = Object.assign({
      log: buyan.createLogger({name: 'ftp-srv'}),
      url: 'ftp://127.0.0.1:21',
      pasv_min: 1024,
      pasv_max: 65535,
      pasv_url: null,
      anonymous: false,
      file_format: 'ls',
      blacklist: [],
      whitelist: [],
      greeting: null,
      tls: false,
      timeout: 0,
      login_timeout: 0,
      data_timeout: 0,
      max_line_length: 4096,
      max_connections: 0,
      max_connections_per_ip: 0,
      pasv_peer_check: true
    }, options);

    this._greeting = this.setupGreeting(this.options.greeting);
    this._features = this.setupFeaturesMessage();

    delete this.options.greeting;

    this.connections = {};
    this.draining = false;
    // Every TCP connection of the listener, a TLS one from before its handshake, and how many each address has.
    this._sockets = new Set();
    this._addresses = new Map();
    this._refused = new WeakSet();
    this.log = this.options.log;
    this.url = nodeUrl.parse(this.options.url);
    this.getNextPasvPort = getNextPortFactory(
      _.get(this, 'url.hostname'),
      _.get(this, 'options.pasv_min'),
      _.get(this, 'options.pasv_max'));

    ['timeout', 'login_timeout', 'data_timeout', 'max_line_length', 'max_connections', 'max_connections_per_ip']
    .forEach((name) => {
      const value = Number(this.options[name]);
      this.options[name] = isNaN(value) ? 0 : value;
    });

    const serverConnectionHandler = (socket) => {
      if (this._refused.has(socket)) return;
      let connection = new Connection(this, {log: this.log, socket});
      this.connections[connection.id] = connection;

      socket.on('close', () => this.disconnectClient(connection.id));
      socket.once('close', () => this.emit('disconnect', {connection, id: connection.id}));

      const greeting = this._greeting || [];
      const features = this._features || 'Ready';
      return connection.reply(220, ...greeting, features)
        .finally(() => socket.resume());
    };
    const serverOptions = Object.assign({}, this.isTLS ? this.options.tls : {}, {pauseOnConnect: true});

    this.server = (this.isTLS ? tls : net).createServer(serverOptions);
    this.server.on('connection', (socket) => this.admit(socket));
    this.server.on(this.isTLS ? 'secureConnection' : 'connection', serverConnectionHandler);
    this.server.on('error', (err) => this.log.error(err, '[Event] error'));
    if (this.options.max_connections > 0) this.server.maxConnections = this.options.max_connections;
  }

  // Counts a TCP connection against its address, and refuses it when the address has max_connections_per_ip already.
  admit(socket) {
    const address = socket.remoteAddress;
    const count = (this._addresses.get(address) || 0) + 1;
    const limit = this.options.max_connections_per_ip;
    if (limit > 0 && count > limit) {
      this._refused.add(socket);
      // A TLS listener has no way to say why before the handshake.
      if (this.isTLS) socket.destroy();
      else {
        // The client can be gone already, and the failed write is not worth the process.
        socket.on('error', () => {});
        socket.end('421 Too many connections from your address\r\n', () => socket.destroy());
      }
      return;
    }
    this._addresses.set(address, count);
    this._sockets.add(socket);
    socket.once('close', () => {
      this._sockets.delete(socket);
      const left = this._addresses.get(address) - 1;
      if (left > 0) this._addresses.set(address, left);
      else this._addresses.delete(address);
    });
  }

  get isTLS() {
    return this.url.protocol === 'ftps:' && this.options.tls;
  }

  listen() {
    if (!this.options.pasv_url) {
      this.log.warn('Passive URL not set. Passive connections not available.');
    }

    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.url.port, this.url.hostname, (err) => {
        this.server.removeListener('error', reject);
        if (err) return reject(err);
        this.log.info({
          protocol: this.url.protocol.replace(/\W/g, ''),
          ip: this.url.hostname,
          port: this.url.port
        }, 'Listening');
        resolve('Listening');
      });
    });
  }

  emitPromise(action, ...data) {
    return new Promise((resolve, reject) => {
      const params = _.concat(data, [resolve, reject]);
      this.emit.call(this, action, ...params);
    });
  }

  setupGreeting(greet) {
    if (!greet) return [];
    const greeting = Array.isArray(greet) ? greet : greet.split('\n');
    return greeting;
  }

  setupFeaturesMessage() {
    let features = [];
    if (this.options.anonymous) features.push('a');

    if (features.length) {
      features.unshift('Features:');
      features.push('.');
    }
    return features.length ? features.join(' ') : 'Ready';
  }

  disconnectClient(id) {
    return new Promise((resolve) => {
      const client = this.connections[id];
      if (!client) return resolve();
      delete this.connections[id];
      try {
        client.close(0);
      } catch (err) {
        this.log.error(err, 'Error closing connection', {id});
      } finally {
        resolve('Disconnected');
      }
    });
  }

  // Stops listening and lets every client finish what it is doing: a client gets a 421 once it has no command running
  // and no data connection pending. After `timeout` ms the clients that are left are disconnected.
  drain({timeout = 0, idle = 5000} = {}) {
    this.log.info('Server draining...');
    this.draining = true;
    this.drainIdle = Math.max(Number(idle) || 0, 0);
    const drained = new Promise((resolve) => this.server.close(() => resolve('Drained')));
    _.forEach(this.connections, (connection) => connection._restartIdleTimer());

    let timer;
    if (timeout > 0) {
      timer = setTimeout(() => {
        Object.keys(this.connections).forEach((id) => this.disconnectClient(id));
        this._sockets.forEach((socket) => socket.destroy());
      }, timeout);
    }
    return drained.finally(() => clearTimeout(timer));
  }

  close() {
    this.log.info('Server closing...');
    this.server.maxConnections = 0;
    return Promise.map(Object.keys(this.connections), (id) => Promise.try(this.disconnectClient.bind(this, id)))
    .then(() => new Promise((resolve) => {
      this.server.close((err) => {
        if (err) this.log.error(err, 'Error closing server');
        resolve('Closed');
      });
    }))
    .then(() => this.removeAllListeners());
  }

}
module.exports = FtpServer;
