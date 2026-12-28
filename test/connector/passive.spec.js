/* eslint no-unused-expressions: 0 */
const {expect} = require('chai');
const sinon = require('sinon');

const Promise = require('bluebird');
const net = require('net');
const bunyan = require('bunyan');

const PassiveConnector = require('../../src/connector/passive');
const {getNextPortFactory} = require('../../src/helpers/find-port');

describe('Connector - Passive //', function () {
  const host = '127.0.0.1';
  let mockConnection = {
    reply: () => Promise.resolve({}),
    close: () => Promise.resolve({}),
    encoding: 'utf8',
    log: bunyan.createLogger({name: 'passive-test'}),
    commandSocket: {
      remoteAddress: '::ffff:127.0.0.1'
    },
    server: {
      url: '',
      getNextPasvPort: getNextPortFactory(host, 1024)
    }
  };
  let sandbox;

  before(() => {
    sandbox = sinon.sandbox.create().usingPromise(Promise);
  });

  beforeEach(() => {
    sandbox.spy(mockConnection, 'reply');
    sandbox.spy(mockConnection, 'close');
  });
  afterEach(() => {
    sandbox.restore();
  });

  it('cannot wait for connection with no server', function (done) {
    let passive = new PassiveConnector(mockConnection);
    passive.waitForConnection()
    .catch((err) => {
      expect(err.name).to.equal('ConnectorError');
      done();
    });
  });

  describe('setup', function () {
    before(function () {
      sandbox.stub(mockConnection.server, 'getNextPasvPort').value(getNextPortFactory(host));
    });

    it('no pasv range provided', function (done) {
      let passive = new PassiveConnector(mockConnection);
      passive.setupServer()
      .catch((err) => {
        try {
          expect(err.name).to.contain('RangeError');
          done();
        } catch (ex) {
          done(ex);
        }
      });
    });
  });

  describe('setup', function () {
    let connection;
    before(function () {
      sandbox.stub(mockConnection.server, 'getNextPasvPort').value(getNextPortFactory(host, -1, -1));

      connection = new PassiveConnector(mockConnection);
    });

    it('has invalid pasv range', function (done) {
      connection.setupServer()
      .catch((err) => {
        expect(err.name).to.contain('RangeError');
        done();
      });
    });
  });

  it('sets up a server', function () {
    let passive = new PassiveConnector(mockConnection);
    return passive.setupServer()
    .then(() => {
      expect(passive.dataServer).to.exist;
      return passive.end();
    });
  });

  describe('setup', function () {
    let passive;
    let closeFnSpy;
    beforeEach(function () {
      passive = new PassiveConnector(mockConnection);
      return passive.setupServer()
      .then(() => {
        closeFnSpy = sandbox.spy(passive.dataServer, 'close');
      });
    });
    afterEach(function () {
      return passive.end();
    });

    it('destroys existing server, then sets up a server', function () {
      return passive.setupServer()
      .then(() => {
        expect(closeFnSpy.callCount).to.equal(1);
        expect(passive.dataServer).to.exist;
      });
    });
  });

  describe('a connection from another address than the control connection', function () {
    let passive;
    function connectFromElsewhere() {
      sandbox.stub(mockConnection.commandSocket, 'remoteAddress').value('10.0.0.1');
      passive = new PassiveConnector(mockConnection);
      return passive.setupServer()
      .then(() => new Promise((resolve) => {
        const socket = net.createConnection(passive.dataServer.address().port, host);
        let closed = false;
        socket.on('error', () => {});
        socket.once('close', () => {
          closed = true;
        });
        // Long enough for the server to have closed the connection, if it is going to.
        setTimeout(() => {
          socket.destroy();
          resolve(closed);
        }, 100);
      }));
    }
    afterEach(() => {
      passive.end();
      delete mockConnection.server.options;
    });

    it('is dropped, and the listener waits on', function () {
      return connectFromElsewhere()
      .then((closed) => {
        expect(closed).to.equal(true);
        expect(passive.dataSocket).to.equal(null);
        expect(passive.dataServer.listening).to.equal(true);
        expect(passive.connection.close.callCount).to.equal(0);
      });
    });

    it('is accepted when pasv_peer_check is false', function () {
      mockConnection.server.options = {pasv_peer_check: false};
      return connectFromElsewhere()
      .then((closed) => {
        expect(closed).to.equal(false);
        expect(passive.dataSocket).to.exist;
      });
    });

    it('is accepted when the pasv_peer_check function says so', function () {
      const seen = [];
      mockConnection.server.options = {
        pasv_peer_check: (controlAddress, dataAddress) => {
          seen.push([controlAddress, dataAddress]);
          return true;
        }
      };
      return connectFromElsewhere()
      .then((closed) => {
        expect(closed).to.equal(false);
        expect(passive.dataSocket).to.exist;
        expect(seen.length).to.equal(1);
        expect(seen[0][0]).to.equal('10.0.0.1');
        expect(seen[0][1]).to.match(/127\.0\.0\.1$/);
      });
    });

    it('is dropped when the pasv_peer_check function answers anything but true, such as a promise', function () {
      mockConnection.server.options = {pasv_peer_check: () => Promise.resolve(false)};
      return connectFromElsewhere()
      .then((closed) => {
        expect(closed).to.equal(true);
        expect(passive.dataSocket).to.equal(null);
      });
    });
  });

  it('stops looking for the connection once waitForConnection has timed out', function () {
    const passive = new PassiveConnector(mockConnection);
    const delaySpy = sandbox.spy(Promise.prototype, 'delay');
    return passive.setupServer()
    .then(() => passive.waitForConnection({timeout: 50, delay: 10}))
    .then(() => {
      throw new Error('Expected a timeout');
    }, (err) => {
      expect(err).to.be.instanceOf(Promise.TimeoutError);
      const calls = delaySpy.callCount;
      return new Promise((resolve) => setTimeout(resolve, 100))
      .then(() => expect(delaySpy.callCount).to.equal(calls));
    })
    .finally(() => passive.end());
  });

  it('fails when it cannot listen on the port it was given', function () {
    const taken = net.createServer();
    return new Promise((resolve) => taken.listen(0, resolve))
    .then(() => {
      sandbox.stub(mockConnection.server, 'getNextPasvPort').value(() => Promise.resolve(taken.address().port));
      mockConnection.server.emit = () => {};
      const passive = new PassiveConnector(mockConnection);
      return passive.setupServer()
      .then(() => {
        throw new Error('Expected a rejection');
      }, (err) => {
        expect(err.name).to.equal('ConnectorError');
        expect(passive.dataServer).to.equal(null);
      });
    })
    .finally(() => {
      delete mockConnection.server.emit;
      taken.close();
    });
  });

  it('leaves the connection with a connector of its own', function () {
    const passive = new PassiveConnector(mockConnection);
    mockConnection.connector = passive;
    return passive.setupServer()
    .then(() => {
      passive.end();
      expect(mockConnection.connector).to.not.equal(passive);
      expect(mockConnection.connector.connection).to.equal(mockConnection);
    });
  });

  it('accepts connection', function () {
    let passive = new PassiveConnector(mockConnection);
    return passive.setupServer()
    .then(() => {
      expect(passive.dataServer).to.exist;

      const {port} = passive.dataServer.address();
      net.createConnection(port, host);
      return passive.waitForConnection();
    })
    .then(() => {
      expect(passive.dataSocket).to.exist;
      passive.end();
    });
  });
});
