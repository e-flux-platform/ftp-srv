const Promise = require('bluebird');
const {expect} = require('chai');
const sinon = require('sinon');

const PassiveConnector = require('../../../src/connector/passive');

const CMD = 'PASV';
describe(CMD, function () {
  let sandbox;
  let client;
  const log = {error: () => {}};
  const {handler} = require(`../../../src/commands/registration/${CMD.toLowerCase()}`);
  const pasv = () => handler.call(client, {log});

  beforeEach(() => {
    sandbox = sinon.sandbox.create().usingPromise(Promise);
    client = {
      ip: '10.0.0.10',
      server: {options: {pasv_url: '192.0.2.1'}},
      reply: sandbox.stub().resolves(),
      connector: {end: sandbox.spy()}
    };
    sandbox.stub(PassiveConnector.prototype, 'setupServer').resolves({
      address: () => ({port: 12345})
    });
  });
  afterEach(() => {
    sandbox.restore();
  });

  it('// unsuccessful | no pasv_url', () => {
    client.server.options.pasv_url = null;
    pasv();
    expect(client.reply.args[0]).to.eql([502]);
  });

  it('// successful | pasv_url is a string', () => {
    return pasv().then(() => {
      expect(client.reply.args[0]).to.eql([227, 'PASV OK (192,0,2,1,48,57)']);
    });
  });

  it('// successful | ends the connector of an earlier PASV', () => {
    const earlier = client.connector;
    return pasv().then(() => {
      expect(earlier.end.callCount).to.equal(1);
      expect(client.connector).to.be.instanceOf(PassiveConnector);
    });
  });

  it('// successful | local client gets its own address', () => {
    client.ip = '127.0.0.1';
    return pasv().then(() => {
      expect(client.reply.args[0]).to.eql([227, 'PASV OK (127,0,0,1,48,57)']);
    });
  });

  it('// successful | pasv_url is a function of the client address', () => {
    client.server.options.pasv_url = (ip) => ip === '10.0.0.10' ? '198.51.100.7' : '192.0.2.1';
    return pasv().then(() => {
      expect(client.reply.args[0]).to.eql([227, 'PASV OK (198,51,100,7,48,57)']);
    });
  });

  it('// successful | pasv_url is a function that returns a promise', () => {
    client.server.options.pasv_url = () => Promise.resolve('198.51.100.7');
    return pasv().then(() => {
      expect(client.reply.args[0]).to.eql([227, 'PASV OK (198,51,100,7,48,57)']);
    });
  });

  it('// unsuccessful | pasv_url function throws', () => {
    client.server.options.pasv_url = () => {
      throw new Error('no address');
    };
    return pasv().then(() => {
      expect(client.reply.args[0]).to.eql([425, 'no address']);
    });
  });

  describe('the passive server', () => {
    let close;

    beforeEach(() => {
      close = sandbox.spy();
      PassiveConnector.prototype.setupServer.callsFake(function () {
        this.dataServer = {close};
        return Promise.resolve({address: () => ({port: 12345})});
      });
    });

    it('// successful | stays open for the data connection', () => {
      return pasv().then(() => {
        expect(close.callCount).to.equal(0);
      });
    });

    it('// unsuccessful | is closed when the pasv_url function throws', () => {
      client.server.options.pasv_url = () => {
        throw new Error('no address');
      };
      return pasv().then(() => {
        expect(client.reply.args[0]).to.eql([425, 'no address']);
        expect(close.callCount).to.equal(1);
      });
    });
  });
});
