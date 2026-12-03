// supertest's request(app) binds a throwaway server with app.listen(0) — on
// the IPv6 wildcard [::] — then dials 127.0.0.1:<port>. On macOS that port can
// already be held on 127.0.0.1 by another local process, which then answers
// instead (stray 401 / socket hang up / parse error / hang). Bind on
// 127.0.0.1 so the kernel never hands out a port that's taken there.
import Test from "supertest/lib/test.js";

const proto = Test.prototype as any;
const originalEnd = proto.end;
proto.serverAddress = function (app: any, path: string) {
  if (!app.address()) {
    this._server = app.listen(0, "127.0.0.1"); // async with a host → port filled in below
    return `http://127.0.0.1:0${path}`;
  }
  return `http://127.0.0.1:${app.address().port}${path}`;
};
proto.end = function (fn: unknown) {
  const server = this._server;
  if (server && !server.listening) {
    server.once("listening", () => {
      this.url = this.url.replace("127.0.0.1:0", `127.0.0.1:${server.address().port}`);
      originalEnd.call(this, fn);
    });
    return this;
  }
  return originalEnd.call(this, fn);
};
