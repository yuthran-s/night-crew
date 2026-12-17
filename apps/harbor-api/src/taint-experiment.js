const express = require("express");
const { exec } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const app = express();

const adminPassword = "supersecretpassword123";
app.locals.adminPassword = adminPassword;

app.get("/experiment/exec", (req, res) => {
  exec("ls " + req.query.dir, (_err, stdout) => res.send(stdout));
});

app.get("/experiment/xss", (req, res) => {
  res.send("<h1>Hello " + req.query.name + "</h1>");
});

app.get("/experiment/read", (req, res) => {
  res.send(fs.readFileSync("/tmp/" + req.query.file, "utf8"));
});

app.get("/experiment/redirect", (req, res) => {
  res.redirect(req.query.next);
});

app.get("/experiment/cookie", (_req, res) => {
  res.cookie("sid", "abc", { path: "/" });
  res.send("ok");
});

app.get("/experiment/hash", (req, res) => {
  const digest = crypto.createHash("md5").update(String(req.query.value)).digest("hex");
  res.send(digest);
});

app.get("/experiment/random", (_req, res) => {
  const token = Math.random().toString(36).slice(2);
  res.send(token);
});

app.get("/experiment/redos", (req, res) => {
  const pattern = /^(a+)+$/;
  res.send(String(pattern.test(String(req.query.value))));
});

app.get("/experiment/cors", (_req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.send("ok");
});

module.exports = app;
