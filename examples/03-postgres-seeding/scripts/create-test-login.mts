// A stub. A real app would hash LOGIN_PASSWORD its own way and insert the account row here.
const { LOGIN, LOGIN_EMAIL, LOGIN_PASSWORD } = process.env;
if (!LOGIN || !LOGIN_EMAIL || !LOGIN_PASSWORD) process.exit(1);
console.log(`would create ${LOGIN} <${LOGIN_EMAIL}>`);
