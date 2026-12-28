const Promise = require('bluebird');

module.exports = {
  directive: 'STOR',
  handler: function ({ log, command } = {}) {
    if (!this.fs) return this.reply(550, 'File system not instantiated');
    if (!this.fs.write) return this.reply(402, 'Not supported by file system');

    const append = command.directive === 'APPE';
    const fileName = command.arg;
    const mode = this.connector.type;
    let socket;
    this.reply(150).then((() => this.connector.socket && this.connector.socket.resume()))
    return this.connector.waitForConnection()
      .tap(() => {
        socket = this.connector.socket;
        this.commandSocket.pause();
      })
      .then(() => Promise.try(() => this.fs.write(fileName, { append, start: this.restByteCount })))
      .then((fsResponse) => {
        let { stream, clientPath } = fsResponse;
        if (!stream && !clientPath) {
          stream = fsResponse;
          clientPath = fileName;
        }
        const serverPath = stream.path || fileName;

        const destroyConnection = (connection, reject) => (err) => {
          try {
            if (connection) {
              if (connection.writable) connection.end();
              connection.destroy(err);
            }
          } finally {
            reject(err);
          }
        };

        const streamPromise = new Promise((resolve, reject) => {
          stream.once('error', destroyConnection(socket, reject));
          stream.once('finish', () => resolve());
        });

        const socketPromise = new Promise((resolve, reject) => {
          // A data connection that closes before its end, as it does when the control connection is gone, leaves a
          // file that is not whole.
          const closed = () => destroyConnection(stream, reject)(new Error('Data connection closed'));
          if (!socket || socket.destroyed) return closed();

          let ended = false;
          socket.pipe(stream, { end: false });
          socket.once('end', () => {
            ended = true;
            if (stream.listenerCount('close')) stream.emit('close');
            else stream.end();
            resolve();
          });
          socket.once('error', destroyConnection(stream, reject));
          socket.once('close', () => ended || closed());
        });

        this.restByteCount = 0;

        return Promise.all([streamPromise, socketPromise])
          .tap(() => this.emit('STOR', null, serverPath, mode))
          .then(() => this.reply(226, clientPath))
          .finally(() => stream.destroy && stream.destroy());
      })
      .catch(Promise.TimeoutError, (err) => {
        log.error(err);
        this.emit('STOR', err, undefined, mode);
        return this.reply(425, 'No connection established');
      })
      .catch((err) => {
        log.error(err);
        this.emit('STOR', err, undefined, mode);
        return this.reply(550, err.message);
      })
      .finally(() => {
        this.connector.end();
        this.commandSocket.resume();
      });
  },
  syntax: '{{cmd}} <path>',
  description: 'Store data as a file at the server site'
};