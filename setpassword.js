// Usage: node setpassword.js "<password>"   (min 8 chars) — saves a scrypt hash to auth.json
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const pw = process.argv[2];
if (process.argv.length > 3) { console.log('Nothing saved. Put the password in quotes if it has spaces:  node setpassword.js "my long password"'); process.exit(1); }
if (!pw || pw.length < 8) { console.log('Usage: node setpassword.js "<password>"  (at least 8 characters)'); process.exit(1); }
const salt = crypto.randomBytes(16), file = path.join(__dirname, 'auth.json');
fs.writeFileSync(file, JSON.stringify({ salt: salt.toString('hex'), hash: crypto.scryptSync(pw, salt, 64).toString('hex') }), { mode: 0o600 });
fs.chmodSync(file, 0o600);
console.log('Password saved. Restart the server. Everyone will have to sign in again.');
