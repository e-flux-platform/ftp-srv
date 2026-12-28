const Promise = require('bluebird');

module.exports = {
  directive: 'RETR',
  handler: function ({ log, command } = {}) {
    if (!this.fs) return this.reply(550, 'File system not instantiated');
    if (!this.fs.read) return this.reply(402, 'Not supported by file system');

    const filePath = command.arg;
    const mode = this.connector.type;
    let socket;
    this.reply(150).then(() => this.connector.socket && this.connector.socket.resume())
    return this.connector.waitForConnection()
      .tap(() => {
        socket = this.connector.socket;
        this.commandSocket.pause();
      })
      .then(() => Promise.try(() => this.fs.read(filePath, { start: this.restByteCount })))
      .then((fsResponse) => {
        let { stream, clientPath } = fsResponse;
        if (!stream && !clientPath) {
          stream = fsResponse;
          clientPath = filePath;
        }
        const serverPath = stream.path || filePath;

        const destroyConnection = (connection, reject) => (err) => {
          if (connection) connection.destroy(err);
          reject(err);
        };

        const eventsPromise = new Promise((resolve, reject) => {
          // A data connection can go away without an error: its client closed it, or the control connection is gone.
          const closed = () => reject(new Error('Data connection closed'));
          if (!socket || socket.destroyed) return closed();

          stream.on('data', (data) => {
            stream.pause();
            socket.write(data, () => stream.resume());
          });
          stream.once('end', () => resolve());
          stream.once('error', destroyConnection(socket, reject));

          socket.once('error', destroyConnection(stream, reject));
          socket.once('close', closed);
        });

        this.restByteCount = 0;

        return eventsPromise.tap(() => this.emit('RETR', null, serverPath, mode))
          .then(() => this.reply(226, clientPath))
          .finally(() => stream.destroy && stream.destroy());
      })
      .catch(Promise.TimeoutError, (err) => {
        log.error(err);
        this.emit('RETR', err, undefined, mode);
        return this.reply(425, 'No connection established');
      })
      .catch((err) => {
        log.error(err);
        this.emit('RETR', err, undefined, mode);
        return this.reply(551, err.message);
      })
      .finally(() => {
        this.connector.end();
        this.commandSocket.resume();
      });
  },
  syntax: '{{cmd}} <path>',
  description: 'Retrieve a copy of the file'
};