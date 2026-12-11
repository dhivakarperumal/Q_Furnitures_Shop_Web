const test = require("node:test");
const assert = require("node:assert/strict");
const { createCartController } = require("./cartController");

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test("cart add resolves the current user ID from the token's database ID", async () => {
  let addedUserId;
  const controller = createCartController({
    async resolveUserId(databaseId) {
      assert.equal(databaseId, 17);
      return "current-user-uuid";
    },
    async add(userId, input) {
      addedUserId = userId;
      return { id: 1, product_id: input.product_id };
    },
  });
  const response = createResponse();

  await controller.add(
    { auth: { id: 17, user_id: "legacy-user-id" }, body: { product_id: 23 } },
    response,
    (error) => { throw error; },
  );

  assert.equal(addedUserId, "current-user-uuid");
  assert.equal(response.statusCode, 201);
});

test("cart add returns 401 when the token does not resolve to an account", async () => {
  let addCalled = false;
  const controller = createCartController({
    async resolveUserId() {
      return null;
    },
    async add() {
      addCalled = true;
    },
  });
  const response = createResponse();

  await controller.add(
    { auth: { id: 17, user_id: "missing-user-id" }, body: { product_id: 23 } },
    response,
    (error) => { throw error; },
  );

  assert.equal(addCalled, false);
  assert.equal(response.statusCode, 401);
});
