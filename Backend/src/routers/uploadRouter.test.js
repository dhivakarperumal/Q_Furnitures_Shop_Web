const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const express = require("express");
const jwt = require("jsonwebtoken");
const { createUploadRouter, uploadsDirectory } = require("./uploadRouter");

test("category image uploads are reachable through the public uploads path", async (t) => {
  const secret = "category-upload-test-secret";
  const publicUploadsDirectory = path.resolve(__dirname, "..", "..", "uploads");
  assert.equal(uploadsDirectory, publicUploadsDirectory);
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const app = express();
  app.use("/uploads", express.static(publicUploadsDirectory, { dotfiles: "deny", index: false }));
  app.use("/api", createUploadRouter({}));
  app.use((error, request, response, next) => {
    response.status(error.status || 500).json({ message: error.message });
  });
  const server = app.listen(0);
  let uploadedFilePath;
  t.after(async () => {
    if (uploadedFilePath) await fs.rm(uploadedFilePath, { force: true });
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });
  await new Promise((resolve) => server.once("listening", resolve));

  const payload = new FormData();
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  payload.append("images", new Blob([imageBytes], {
    type: "image/png",
  }), "category.png");
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/uploads/categories`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${jwt.sign({ role: "admin", user_id: "admin-1" }, secret)}`,
    },
    body: payload,
  });

  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.images.length, 1);
  assert.match(body.images[0], /^\/uploads\/categories\/[0-9a-f-]+\.png$/);
  uploadedFilePath = path.join(publicUploadsDirectory, "categories", path.basename(body.images[0]));
  await assert.doesNotReject(fs.access(uploadedFilePath));
  const imageResponse = await fetch(`http://127.0.0.1:${server.address().port}${body.images[0]}`);
  assert.equal(imageResponse.status, 200);
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), imageBytes);
});
