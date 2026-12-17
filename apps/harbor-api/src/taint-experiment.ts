import { execSync } from "child_process";
import express, { type Request, type Response } from "express";

const directApp = express();
directApp.get("/experiment-ts/exec", (req: Request, res: Response) => {
  const dir = req.query.dir;
  if (typeof dir === "string") {
    res.send(execSync(`ls ${dir}`, { encoding: "utf8" }));
  }
});

directApp.get("/experiment-ts/xss", (req: Request, res: Response) => {
  const name = req.query.name;
  if (typeof name === "string") {
    res.send(`<h1>Hello ${name}</h1>`);
  }
});

export function createFactoryExperimentApp() {
  const factoryApp = express();
  factoryApp.get("/experiment-ts/factory-exec", (req: Request, res: Response) => {
    const dir = req.query.dir;
    if (typeof dir === "string") {
      res.send(execSync(`ls ${dir}`, { encoding: "utf8" }));
    }
  });
  factoryApp.get("/experiment-ts/factory-xss", (req: Request, res: Response) => {
    const name = req.query.name;
    if (typeof name === "string") {
      res.send(`<h1>Hello ${name}</h1>`);
    }
  });
  return factoryApp;
}

export { directApp };
