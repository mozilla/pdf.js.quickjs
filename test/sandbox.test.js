/*
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 * THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { after, before, beforeEach, describe, test } = require("node:test");

const buildDir = process.env.QUICKJS_BUILD_DIR;
const skip = !buildDir && "QUICKJS_BUILD_DIR isn't set";

describe("sandbox", { skip }, () => {
  const calls = [];
  const dumps = [];
  const errors = [];
  let module;

  before(async () => {
    const dir = resolve(buildDir);
    const wasm = new WebAssembly.Module(
      readFileSync(join(dir, "quickjs-eval.wasm")),
    );
    const { default: QuickJS } = await import(
      pathToFileURL(join(dir, "quickjs-eval.js"))
    );
    // The module targets the web: give it the window it reports to.
    globalThis.window = {
      JSON,
      alert: (message) => errors.push(message),
      console: {
        log: (_prefix, data) => dumps.push(data),
        error: (message) => errors.push(message),
      },
    };
    module = await QuickJS({
      instantiateWasm(imports, receiveInstance) {
        const instance = new WebAssembly.Instance(wasm, imports);
        receiveInstance(instance, wasm);
        return instance.exports;
      },
      externalCall(name, args) {
        calls.push({ name, args });
      },
    });
  });

  after(() => {
    module?.ccall("nukeSandbox", null, []);
    delete globalThis.window;
  });

  beforeEach(() => {
    calls.length = 0;
    dumps.length = 0;
    errors.length = 0;
    const setup = `
      function unexpectedCallback() {
        dump("unexpected callback");
      }
      () => {};
    `;
    const ok = module.ccall("init", "number", ["string", "number"], [setup, 0]);
    assert.equal(ok, 1);
  });

  const run = (code) =>
    module.ccall("evalInSandbox", null, ["string", "number"], [code, 0]);

  describe("bridge serialization", () => {
    test("ignores a script-defined toJSON", () => {
      run(`
        Object.prototype.toJSON = unexpectedCallback;
        Date.prototype.toJSON = unexpectedCallback;
        const value = { a: [1, "x"], d: new Date(0), bad: new Date(NaN) };
        callExternalFunction("send", [value]);
        dump(value);
      `);
      const expected = {
        a: [1, "x"],
        d: "1970-01-01T00:00:00.000Z",
        bad: null,
      };
      assert.deepEqual(errors, []);
      assert.deepEqual(calls, [{ name: "send", args: [expected] }]);
      assert.deepEqual(dumps, [expected]);
    });

    test("keeps toJSON for JSON.stringify in the sandbox", () => {
      run(`dump(JSON.stringify({ toJSON: () => 7 }));`);
      assert.deepEqual(dumps, ["7"]);
    });

    test("serializes shared values and rejects cycles with an inherited setter", () => {
      run(`
        Object.defineProperty(Array.prototype, 0, { set: unexpectedCallback });
        const value = {};
        callExternalFunction("send", [value, value]);
        value.self = [value];
        callExternalFunction("send", [value]);
      `);
      assert.deepEqual(calls, [{ name: "send", args: [{}, {}] }]);
      assert.deepEqual(dumps, []);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /^Quickjs -- TypeError: circular reference\n/);
    });
  });

  describe("error reporting", () => {
    const fallback = "Quickjs -- Error: Unknown error\n";

    function reported(code) {
      run(code);
      assert.deepEqual({ calls, dumps }, { calls: [], dumps: [] });
      assert.equal(errors.length, 1);
      return errors[0];
    }

    test("reports a built-in error with its stack", () => {
      assert.match(
        reported(`null.x;`),
        /^Quickjs -- TypeError: .+\n\s+at <eval>/,
      );
    });

    test("reports a message built by concatenation", () => {
      const report = reported(`
        const part = "ab".repeat(300); // Long enough to make part + part a rope.
        const error = new Error();
        error.message = part + part;
        throw error;
      `);
      assert.equal(
        report.split("\n", 1)[0],
        `Quickjs -- Error: ${"ab".repeat(600)}`,
      );
    });

    test("reports a thrown string", () => {
      assert.equal(reported(`throw "oops";`), "Quickjs -- Error: oops\n");
    });

    test("reports a thrown number", () => {
      assert.equal(reported(`throw 42;`), "Quickjs -- Error: 42\n");
    });

    test("uses the fallback for a thrown symbol", () => {
      assert.equal(reported(`throw Symbol("s");`), fallback);
    });

    test("doesn't run getters", () => {
      assert.equal(
        reported(`
          const accessor = { get: unexpectedCallback };
          throw Object.defineProperties({}, {
            name: accessor,
            message: accessor,
            stack: accessor,
          });
        `),
        fallback,
      );
    });

    test("doesn't coerce object-valued messages", () => {
      assert.equal(
        reported(`
          throw { message: { [Symbol.toPrimitive]: unexpectedCallback } };
        `),
        fallback,
      );
    });

    test("doesn't run proxy traps", () => {
      assert.equal(
        reported(`
          throw new Proxy(new Error("x"), {
            get: unexpectedCallback,
            getOwnPropertyDescriptor: unexpectedCallback,
          });
        `),
        fallback,
      );
    });
  });
});
