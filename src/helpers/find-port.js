const net = require('net');
const errors = require('../errors');

const MAX_PORT = 65535;

function* portNumberGenerator(min, max = MAX_PORT) {
  let current = min;
  while (true) {
    if (current > MAX_PORT || current > max) {
      current = min;
    }
    yield current++;
  }
}

// By default every port of the range is tried once before giving up.
function getNextPortFactory(host, portMin, portMax, maxAttempts = Math.min(portMax || MAX_PORT, MAX_PORT) - portMin + 1) {
  const nextPortNumber = portNumberGenerator(portMin, portMax);

  return () => new Promise((resolve, reject) => {
    const portCheckServer = net.createServer();
    portCheckServer.maxConnections = 0;

    let attemptCount = 0;
    const tryGetPort = () => {
      attemptCount++;
      if (attemptCount > maxAttempts) {
        reject(new errors.ConnectorError('Unable to find valid port'));
        return;
      }

      const {value: port} = nextPortNumber.next();

      portCheckServer.removeAllListeners();
      portCheckServer.once('error', (err) => {
        if (['EADDRINUSE'].includes(err.code)) {
          tryGetPort();
        } else {
          reject(err);
        }
      });
      portCheckServer.once('listening', () => {
        portCheckServer.removeAllListeners();
        portCheckServer.close(() => resolve(port));
      });

      try {
        portCheckServer.listen(port, host);
      } catch (err) {
        reject(err);
      }
    };

    tryGetPort();
  });
}

module.exports = {
  getNextPortFactory,
  portNumberGenerator
};
