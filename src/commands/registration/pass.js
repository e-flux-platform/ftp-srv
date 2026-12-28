module.exports = {
  directive: 'PASS',
  handler: function ({log, command} = {}) {
    if (!this.username) return this.reply(503);
    if (this.authenticated) return this.reply(202);
    // One login at a time: a password that arrives while another is being checked starts no second one.
    if (this._loggingIn) return this.reply(503);

    // 332 : require account name (ACCT)

    const password = command.arg;
    if (!password) return this.reply(501, 'Must provide password');
    return this.login(this.username, password)
    .then(() => {
      return this.reply(230);
    })
    .catch((err) => {
      log.error(err);
      // No second try on the same connection: a client that guesses has to connect again for each one.
      return this.reply(530, err.message || 'Authentication failed')
      .then(() => this.close(0));
    });
  },
  syntax: '{{cmd}} <password>',
  description: 'Authentication password',
  flags: {
    no_auth: true
  }
};
