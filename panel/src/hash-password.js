"use strict";

const { hashPassword } = require("./auth");

const password = process.argv[2];
if (!password || password.length < 8) {
  console.error("Usage: node src/hash-password.js <password-min-8-chars>");
  process.exit(1);
}

console.log(hashPassword(password));
