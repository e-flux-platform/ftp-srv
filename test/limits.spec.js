/* eslint no-unused-expressions: 0 */
const {expect} = require('chai');
const sinon = require('sinon');
const bunyan = require('bunyan');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const {PassThrough, Readable, Writable} = require('stream');

const FtpServer = require('../src');
const Connection = require('../src/connection');

const HOST = '127.0.0.1';
const PORT = 8890;
const PASV_MIN = 8900;
const PASV_MAX = 8919;

describe('Limits and drain', function () {
  this.timeout(6000);

  const log = bunyan.createLogger({name: 'limits-test', level: bunyan.FATAL + 1});
  let server;
  let logins;
  // How long the server takes over a login, for what a client sends in the meantime.
  let loginDelay;
  // What the file system of the test hands out for the next RETR and the next STOR.
  let readStream;
  let writeStream;
  // The transfers the connections reported, as [command, error].
  let transfers;
  // A directory for the file system of the library itself, in place of the one of the test.
  let root;
  const certificate = {
    key: fs.readFileSync(`${__dirname}/cert/server.key`),
    cert: fs.readFileSync(`${__dirname}/cert/server.crt`)
  };

  function startServer(options = {}) {
    logins = 0;
    transfers = [];
    server = new FtpServer(Object.assign({
      log,
      url: `ftp://${HOST}:${PORT}`,
      pasv_url: HOST,
      pasv_min: PASV_MIN,
      pasv_max: PASV_MAX
    }, options));
    server.on('login', ({connection, password}, resolve, reject) => {
      logins++;
      const answer = () => {
        if (password !== 'test') return reject(new Error('Access denied'));
        ['RETR', 'STOR'].forEach((command) => connection.on(command, (err) => transfers.push([command, err])));
        resolve(root ? {root} : {
          fs: {
            get: () => ({isDirectory: () => false, size: 0, mtime: new Date()}),
            read: () => readStream,
            write: () => writeStream
          }
        });
      };
      if (loginDelay) setTimeout(answer, loginDelay);
      else answer();
    });
    return server.listen();
  }

  afterEach(() => {
    root = undefined;
    loginDelay = undefined;
    return server && server.close();
  });

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function until(condition, what, timeout = 2000) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (condition()) return resolve();
        if (Date.now() - started > timeout) return reject(new Error(`Timed out waiting for ${what}`));
        setTimeout(check, 5);
      };
      check();
    });
  }

  // A client that keeps what the server said.
  function connect() {
    const socket = net.createConnection(PORT, HOST);
    const client = {socket, text: '', closed: false};
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      client.text += chunk;
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      client.closed = true;
    });
    client.send = (line) => socket.write(`${line}\r\n`);
    client.waitFor = (pattern, timeout) => until(() => pattern.test(client.text), `${pattern} in "${client.text}"`, timeout);
    client.waitForClose = () => until(() => client.closed, 'the connection to close');
    return client;
  }

  async function login() {
    const client = connect();
    await client.waitFor(/^220/m);
    client.send('USER test');
    await client.waitFor(/^331/m);
    client.send('PASS test');
    await client.waitFor(/^230/m);
    return client;
  }

  async function passivePort(client) {
    const before = client.text.length;
    client.send('PASV');
    let match;
    await until(() => (match = /^227 .*\(\d+,\d+,\d+,\d+,(\d+),(\d+)\)/m.exec(client.text.slice(before))), 'the 227 reply');
    return Number(match[1]) * 256 + Number(match[2]);
  }

  // The data connection of a client, with what it received.
  function connectData(port) {
    const socket = net.createConnection(port, HOST);
    const data = {socket, text: ''};
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data.text += chunk;
    });
    socket.on('error', () => {});
    return new Promise((resolve) => socket.once('connect', () => resolve(data)));
  }

  function expectRefused(port) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(port, HOST);
      socket.once('error', (err) => err.code === 'ECONNREFUSED' ? resolve() : reject(err));
      socket.once('connect', () => {
        socket.destroy();
        reject(new Error(`Port ${port} still accepts connections`));
      });
    });
  }

  describe('command lines', function () {
    beforeEach(() => startServer());

    it('closes a connection whose line is longer than max_line_length', async () => {
      const client = connect();
      await client.waitFor(/^220/m);
      client.socket.write('A'.repeat(4097));
      await client.waitFor(/^500 /m);
      await client.waitForClose();
    });

    it('handles a command that arrives in two segments', async () => {
      const client = connect();
      await client.waitFor(/^220/m);
      client.socket.write('NO');
      await delay(20);
      client.socket.write('OP\r\n');
      await client.waitFor(/^200/m);
    });

    it('handles a command and the start of the next one in a segment', async () => {
      const client = connect();
      await client.waitFor(/^220/m);
      client.socket.write('NOOP\r\nSY');
      await client.waitFor(/^200/m);
      client.socket.write('ST\r\n');
      await client.waitFor(/^215/m);
    });
  });

  describe('AUTH TLS', function () {
    beforeEach(() => startServer({tls: certificate}));

    // The encrypted session of a client that was told 234.
    async function upgrade(client) {
      const socket = tls.connect({socket: client.socket, rejectUnauthorized: false});
      const session = {text: ''};
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        session.text += chunk;
      });
      socket.on('error', () => {});
      await new Promise((resolve) => socket.once('secureConnect', resolve));
      session.write = (text) => socket.write(text);
      session.waitFor = (pattern) => until(() => pattern.test(session.text), `${pattern} in "${session.text}"`);
      return session;
    }

    it('does not join what came in the clear behind it to the first encrypted command', async () => {
      const client = connect();
      await client.waitFor(/^220/m);
      client.socket.write('AUTH TLS\r\nSY');
      await client.waitFor(/^234/m);
      const session = await upgrade(client);
      session.write('ST\r\n');
      await session.waitFor(/^\d{3} /m);
      expect(session.text).to.not.match(/^215/m);
    });

    it('drops a command that came in the clear behind it', async () => {
      const client = connect();
      await client.waitFor(/^220/m);
      client.socket.write('AUTH TLS\r\nSYST\r\n');
      await client.waitFor(/^234/m);
      const session = await upgrade(client);
      session.write('NOOP\r\n');
      await session.waitFor(/^200/m);
      expect(session.text).to.not.match(/^215/m);
    });
  });

  describe('login', function () {
    it('closes the connection after a failed login', async () => {
      await startServer();
      const client = connect();
      await client.waitFor(/^220/m);
      client.send('USER test');
      await client.waitFor(/^331/m);
      client.send('PASS wrong');
      await client.waitFor(/^530 /m);
      await client.waitForClose();
    });

    it('closes the connection after a failed login of an anonymous user, before it can try a password', async () => {
      await startServer({anonymous: true});
      const client = connect();
      await client.waitFor(/^220/m);
      client.send('USER anonymous');
      await client.waitFor(/^530 /m);
      await client.waitForClose();
      expect(logins).to.equal(1);
    });

    it('drops the commands that follow a failed login in the same segment', async () => {
      await startServer();
      const client = connect();
      await client.waitFor(/^220/m);
      client.socket.write('USER test\r\nPASS wrong\r\nPASS wrong\r\nPASS wrong\r\n');
      await client.waitForClose();
      await delay(50);
      expect(logins).to.equal(1);
    });

    it('starts no second login while one is being checked', async () => {
      loginDelay = 100;
      await startServer();
      const client = connect();
      await client.waitFor(/^220/m);
      client.send('USER test');
      await client.waitFor(/^331/m);
      client.send('PASS wrong');
      await delay(20);
      client.send('PASS test');
      await client.waitFor(/^503 /m);
      await client.waitForClose();
      await delay(150);
      expect(logins).to.equal(1);
      expect(client.text).to.not.match(/^230/m);
    });

    it('takes no password while the login of an anonymous user is being checked', async () => {
      loginDelay = 100;
      await startServer({anonymous: true});
      const client = connect();
      await client.waitFor(/^220/m);
      client.send('USER anonymous');
      await delay(20);
      client.send('PASS test');
      await client.waitFor(/^503 /m);
      await delay(150);
      expect(logins).to.equal(1);
    });

    it('closes a connection that did not log in within login_timeout', async () => {
      await startServer({login_timeout: 100});
      const client = connect();
      await client.waitFor(/^220/m);
      client.send('USER test');
      await client.waitFor(/^421 /m);
      await client.waitForClose();
    });

    it('keeps a connection that logged in within login_timeout', async () => {
      await startServer({login_timeout: 100});
      const client = await login();
      await delay(200);
      client.send('NOOP');
      await client.waitFor(/^200/m);
    });
  });

  describe('timeout', function () {
    it('closes a connection that is idle for longer than timeout', async () => {
      await startServer({timeout: 100});
      const client = await login();
      await client.waitFor(/^421 /m);
      await client.waitForClose();
    });

    it('starts counting again after each command', async () => {
      await startServer({timeout: 150});
      const client = await login();
      for (let i = 0; i < 4; i++) {
        await delay(75);
        client.send('NOOP');
      }
      await delay(75);
      expect(client.closed).to.equal(false);
    });

    it('does not count the time of a transfer', async () => {
      await startServer({timeout: 100});
      const client = await login();
      const data = await connectData(await passivePort(client));
      readStream = new PassThrough();
      client.send('RETR file');
      await client.waitFor(/^150/m);
      readStream.write('one');
      await delay(250);
      expect(client.closed).to.equal(false);
      readStream.end('two');
      await client.waitFor(/^226/m);
      expect(data.text).to.equal('onetwo');
    });

    it('ends a transfer whose data connection stalls for longer than data_timeout', async () => {
      await startServer({data_timeout: 150});
      const client = await login();
      const port = await passivePort(client);
      // This client never reads, so the buffers fill up and the transfer stops moving.
      const socket = net.createConnection(port, HOST);
      socket.on('error', () => {});
      readStream = new Readable({
        read() {
          this.push(Buffer.alloc(64 * 1024));
        }
      });
      client.send('RETR file');
      await client.waitFor(/^150/m);
      await client.waitFor(/^551 /m, 5000);
      expect(readStream.destroyed).to.equal(true);
      socket.destroy();
    });
  });

  describe('connection limits', function () {
    it('refuses the connections above max_connections', async () => {
      await startServer({max_connections: 2});
      const first = connect();
      const second = connect();
      await first.waitFor(/^220/m);
      await second.waitFor(/^220/m);
      const third = connect();
      await third.waitForClose();
      expect(third.text).to.equal('');
    });

    it('refuses the connections of an address above max_connections_per_ip', async () => {
      await startServer({max_connections_per_ip: 1});
      const first = connect();
      await first.waitFor(/^220/m);
      const second = connect();
      await second.waitFor(/^421 /m);
      await second.waitForClose();
      expect(second.text).to.not.match(/^220/m);
    });

    it('refuses them on a TLS listener too, without a connection of the server', async () => {
      await startServer({url: `ftps://${HOST}:${PORT}`, tls: certificate, max_connections_per_ip: 1});
      const open = () => {
        const client = {text: '', closed: false};
        client.socket = tls.connect({host: HOST, port: PORT, rejectUnauthorized: false});
        client.socket.setEncoding('utf8');
        client.socket.on('data', (chunk) => {
          client.text += chunk;
        });
        client.socket.on('error', () => {});
        client.socket.on('close', () => {
          client.closed = true;
        });
        return client;
      };
      const first = open();
      await until(() => /^220/m.test(first.text), 'the greeting');
      const second = open();
      await until(() => second.closed, 'the second connection to close');
      expect(second.text).to.equal('');
      expect(Object.keys(server.connections)).to.have.length(1);
      first.socket.destroy();
    });

    it('survives a client that is gone before it is told so', async () => {
      await startServer({max_connections_per_ip: 1});
      const first = connect();
      await first.waitFor(/^220/m);
      // A socket whose peer has reset: the write of the refusal fails.
      const gone = new EventEmitter();
      gone.remoteAddress = first.socket.remoteAddress;
      gone.destroy = () => {};
      gone.end = () => gone.emit('error', Object.assign(new Error('write EPIPE'), {code: 'EPIPE'}));
      expect(() => server.admit(gone)).to.not.throw();
    });

    it('accepts an address again once its connections are gone', async () => {
      await startServer({max_connections_per_ip: 1});
      const first = connect();
      await first.waitFor(/^220/m);
      first.socket.destroy();
      await until(() => Object.keys(server.connections).length === 0, 'the server to see the close');
      const second = connect();
      await second.waitFor(/^220/m);
    });
  });

  describe('passive ports', function () {
    it('closes the listener of an earlier PASV', async () => {
      await startServer();
      const client = await login();
      const first = await passivePort(client);
      const second = await passivePort(client);
      expect(second).to.not.equal(first);
      await expectRefused(first);
    });

    it('stops listening once the data connection is made, and still transfers', async () => {
      await startServer();
      const client = await login();
      const port = await passivePort(client);
      const data = await connectData(port);
      await delay(50);
      await expectRefused(port);
      readStream = Readable.from(['hello']);
      client.send('RETR file');
      await client.waitFor(/^226/m);
      await until(() => data.text === 'hello', 'the file');
    });

    it('finds the free port of a range that is taken but for its end', async () => {
      const taken = [];
      for (let port = PASV_MIN; port < PASV_MAX; port++) {
        const blocker = net.createServer();
        await new Promise((resolve) => blocker.listen(port, HOST, resolve));
        taken.push(blocker);
      }
      try {
        await startServer();
        const client = await login();
        expect(await passivePort(client)).to.equal(PASV_MAX);
      } finally {
        taken.forEach((blocker) => blocker.close());
      }
    });
  });

  describe('connections that go away', function () {
    async function startDownload() {
      await startServer();
      const client = await login();
      const data = await connectData(await passivePort(client));
      readStream = new PassThrough();
      client.send('RETR file');
      await client.waitFor(/^150/m);
      readStream.write('one');
      await until(() => data.text === 'one', 'the first part');
      return {client, data};
    }

    async function startUpload() {
      await startServer();
      const client = await login();
      const data = await connectData(await passivePort(client));
      const received = [];
      writeStream = new Writable({
        write(chunk, encoding, callback) {
          received.push(chunk.toString());
          callback();
        }
      });
      client.send('STOR file');
      await client.waitFor(/^150/m);
      data.socket.write('one');
      await until(() => received.join('') === 'one', 'the first part');
      return {client, data};
    }

    it('ends a download whose data connection closes while there is nothing to send', async () => {
      const {client, data} = await startDownload();
      data.socket.destroy();
      await client.waitFor(/^551 Data connection closed/m);
      expect(readStream.destroyed).to.equal(true);
      expect(transfers).to.have.length(1);
      expect(transfers[0][1]).to.be.an('error');
    });

    it('takes the next command after such a download', async () => {
      const {client, data} = await startDownload();
      data.socket.destroy();
      await client.waitFor(/^551 /m);
      client.send('NOOP');
      await client.waitFor(/^200 /m);
    });

    it('ends a download whose control connection closes', async () => {
      const {client} = await startDownload();
      client.socket.destroy();
      await until(() => readStream.destroyed, 'the source to be closed');
      await until(() => transfers.length === 1, 'the transfer to be reported');
      expect(transfers[0][1]).to.be.an('error');
    });

    it('ends an upload whose control connection closes', async () => {
      const {client} = await startUpload();
      client.socket.destroy();
      await until(() => writeStream.destroyed, 'the destination to be closed');
      await until(() => transfers.length === 1, 'the transfer to be reported');
      expect(transfers[0][1]).to.be.an('error');
    });

    describe('with the file system of the library', function () {
      let file;

      // An upload onto a file that holds "kept", cut off by the close of its control connection.
      async function cutOff(...commands) {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'ftp-srv-'));
        file = path.join(root, 'file');
        fs.writeFileSync(file, 'kept');
        await startServer();
        const client = await login();
        const data = await connectData(await passivePort(client));
        commands.forEach((command) => client.send(command));
        await client.waitFor(/^150/m);
        data.socket.write('more');
        await until(() => fs.readFileSync(file).includes('more'), 'the first part');
        client.socket.destroy();
        await until(() => transfers.length === 1, 'the transfer to be reported');
        // Time for the removal of the file, which nothing reports.
        await delay(100);
      }

      afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

      it('keeps the file of an append that is cut off', async () => {
        await cutOff('APPE file');
        expect(fs.readFileSync(file, 'utf8')).to.equal('keptmore');
      });

      it('keeps the file of a resumed upload that is cut off', async () => {
        await cutOff('REST 4', 'STOR file');
        expect(fs.existsSync(file)).to.equal(true);
      });

      it('removes what a new upload left when it is cut off', async () => {
        await cutOff('STOR file');
        expect(fs.existsSync(file)).to.equal(false);
      });
    });

    it('still completes an upload whose client closes its data connection at the end', async () => {
      const {client, data} = await startUpload();
      data.socket.end('two');
      await client.waitFor(/^226/m);
      expect(writeStream.writableFinished).to.equal(true);
      expect(transfers).to.deep.equal([['STOR', null]]);
    });

    it('closes a connection whose client does not take the reply', () => {
      const clock = sinon.useFakeTimers();
      try {
        const socket = new EventEmitter();
        Object.assign(socket, {
          writable: true,
          remoteAddress: HOST,
          address: () => ({port: PORT}),
          // The buffers are full: this write never completes.
          write: () => false,
          destroy: sinon.spy()
        });
        const connection = new Connection({options: {}, emit: () => {}}, {log, socket});
        connection.close(421, 'Timeout');
        expect(socket.destroy.called).to.equal(false);
        clock.tick(5000);
        expect(socket.destroy.called).to.equal(true);
      } finally {
        clock.restore();
      }
    });
  });

  describe('drain', function () {
    it('stops accepting connections', async () => {
      await startServer();
      await server.drain();
      await expectRefused(PORT);
    });

    it('closes a connection with a 421 once it has been idle for the given time', async () => {
      await startServer();
      const client = await login();
      const drained = server.drain({idle: 150});
      await delay(75);
      expect(client.closed).to.equal(false);
      expect(client.text).to.not.match(/^421 /m);
      await client.waitFor(/^421 /m);
      await client.waitForClose();
      await drained;
    });

    it('closes a connection that has not logged in the same way', async () => {
      await startServer();
      const client = connect();
      await client.waitFor(/^220/m);
      const drained = server.drain({idle: 50});
      await client.waitFor(/^421 /m);
      await client.waitForClose();
      await drained;
    });

    it('leaves a client the time to quit after its transfer', async () => {
      await startServer();
      const client = await login();
      const data = await connectData(await passivePort(client));
      readStream = Readable.from(['hello']);
      const draining = server.drain({idle: 500});
      client.send('RETR file');
      await client.waitFor(/^226/m);
      await delay(100);
      expect(client.text).to.not.match(/^421 /m);
      expect(client.closed).to.equal(false);

      client.send('QUIT');
      await client.waitFor(/^221/m);
      await client.waitForClose();
      await draining;
      expect(client.text).to.not.match(/^421 /m);
      expect(data.text).to.equal('hello');
    });

    it('lets a transfer finish, then closes its connection', async () => {
      await startServer();
      const client = await login();
      const data = await connectData(await passivePort(client));
      readStream = new PassThrough();
      client.send('RETR file');
      await client.waitFor(/^150/m);
      readStream.write('one');

      let drained = false;
      const draining = server.drain({idle: 30}).then(() => {
        drained = true;
      });
      await delay(150);
      expect(drained).to.equal(false);
      expect(client.closed).to.equal(false);

      readStream.end('two');
      await client.waitFor(/^226/m);
      await client.waitFor(/^421 /m);
      await client.waitForClose();
      await draining;
      expect(data.text).to.equal('onetwo');
      expect(client.text.indexOf('226')).to.be.below(client.text.indexOf('421'));
    });

    it('lets a client that was given a passive port make its transfer', async () => {
      await startServer();
      const client = await login();
      const port = await passivePort(client);
      const draining = server.drain({idle: 300});
      await delay(50);
      expect(client.closed).to.equal(false);

      const data = await connectData(port);
      readStream = Readable.from(['hello']);
      client.send('RETR file');
      await client.waitFor(/^226/m);
      await client.waitForClose();
      await draining;
      expect(data.text).to.equal('hello');
    });

    it('closes what is left after its timeout', async () => {
      await startServer();
      const client = await login();
      await connectData(await passivePort(client));
      readStream = new PassThrough();
      client.send('RETR file');
      await client.waitFor(/^150/m);

      await server.drain({timeout: 100});
      await client.waitForClose();
    });
  });

  it('leaves the signals of the process alone', () => {
    const before = process.listenerCount('SIGTERM');
    new FtpServer({log});
    expect(process.listenerCount('SIGTERM')).to.equal(before);
  });
});
