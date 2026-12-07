const test = require("node:test");
const assert = require("node:assert/strict");
const {
  EMPLOYEE_MAP,
  ACTIVE_EMPLOYEE_FIRST_NAMES,
  loadEmployeeMap,
  hasAnswerAvatar,
} = require("./names");

test("all active employees are valid guesses, but only employees with avatars are answers", async () => {
  let queryText;
  const pool = {
    async query(sql) {
      queryText = sql;
      return {
        rows: [
          { name: "McGowan Day", avatar_url: "", title: "Customer Success Manager" },
          { name: "Ada Lovelace", avatar_url: "https://example.com/ada.jpg", title: "Engineer" },
        ],
      };
    },
  };

  await loadEmployeeMap(pool);

  assert.match(queryText, /WHERE active = true/);
  assert.doesNotMatch(queryText, /avatar_url/);
  assert.equal(ACTIVE_EMPLOYEE_FIRST_NAMES.has("MCGOWAN"), true);
  assert.equal(ACTIVE_EMPLOYEE_FIRST_NAMES.has("ADA"), true);
  assert.equal(EMPLOYEE_MAP.MCGOWAN, undefined);
  assert.equal(EMPLOYEE_MAP.ADA[0].fullName, "Ada Lovelace");
});

test("Gravatar fallback avatars stay guessable but cannot be answers", async () => {
  const originalUrl = "https://secure.gravatar.com/avatar/abc.jpg?s=512&d=https%3A%2F%2Fa.slack-edge.com%2Fdefault.png";
  const requests = [];
  const fetchAvatar = async (url, options) => {
    requests.push({ url, options });
    return { status: url.pathname.includes("real") ? 200 : 404 };
  };
  const pool = {
    async query() {
      return { rows: [
        { name: "Kenta Onimura", avatar_url: originalUrl },
        { name: "Alice Example", avatar_url: originalUrl.replace("abc", "real") },
      ] };
    },
  };

  await loadEmployeeMap(pool, fetchAvatar);

  assert.equal(ACTIVE_EMPLOYEE_FIRST_NAMES.has("KENTA"), true);
  assert.equal(EMPLOYEE_MAP.KENTA, undefined);
  assert.equal(EMPLOYEE_MAP.ALICE[0].fullName, "Alice Example");
  assert.equal(requests.length, 2);
  for (const { url, options } of requests) {
    assert.equal(url.searchParams.get("d"), "404");
    assert.equal(options.method, "HEAD");
  }
  assert.equal(await hasAnswerAvatar(originalUrl, async () => { throw new Error("offline"); }), false);
});
