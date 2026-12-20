"use strict";

const { hashPassword } = require("./auth");
const { createPanelDb } = require("./db");

const password = process.env.NEW_ADMIN_PASSWORD || "";
const username = process.env.ADMIN_USERNAME || "admin";
const panelDataDir = process.env.PANEL_DATA_DIR || "/panel-data";

if (!password || password.length < 8) {
  console.error("Error: NEW_ADMIN_PASSWORD env var must be at least 8 characters.");
  process.exit(1);
}

const db = createPanelDb(panelDataDir);
try {
  const hash = hashPassword(password);
  db.setUserPasswordByUsername(username, hash, "admin");
  console.log("Admin password updated in SQLite.");
} finally {
  db.close();
}
