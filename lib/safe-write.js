// Saving straight over a file leaves it half-written if the app or PC dies, so write a
// temporary file first and rename it over the old one.
const fs = require('fs');

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (_) { // Windows refuses the rename while a virus scanner holds the old file
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
}

// A file that cannot be read gets replaced by the next save, so keep a copy of it.
function keepUnreadable(file) {
  try { fs.copyFileSync(file, `${file}.bad`); } catch (_) { }
}

module.exports = { writeFileAtomic, keepUnreadable };
