const test = require("node:test");
const assert = require("node:assert/strict");
const { createCartService } = require("./cartService");

test("resolves a token's database ID to the current user ID", async () => {
  let query;
  const service = createCartService({
    async execute(sql, parameters) {
      query = { sql, parameters };
      return [[{ user_id: "current-user-uuid" }]];
    },
  });

  assert.equal(await service.resolveUserId(17, "legacy-user-id"), "current-user-uuid");
  assert.match(query.sql, /WHERE id = \? LIMIT 1/);
  assert.deepEqual(query.parameters, [17]);
});

test("resolves a valid claimed user ID when a token has no database ID", async () => {
  let query;
  const service = createCartService({
    async execute(sql, parameters) {
      query = { sql, parameters };
      return [[{ user_id: "current-user-uuid" }]];
    },
  });

  assert.equal(await service.resolveUserId(undefined, "current-user-uuid"), "current-user-uuid");
  assert.match(query.sql, /WHERE user_id = \? LIMIT 1/);
  assert.deepEqual(query.parameters, ["current-user-uuid"]);
});
