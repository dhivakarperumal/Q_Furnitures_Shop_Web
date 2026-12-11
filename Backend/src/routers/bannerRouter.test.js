const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const createBannerRouter = require("./bannerRouter");

test("allows editing and deleting a legacy banner with ID zero", async (t) => {
  const secret = "banner-router-test-secret";
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const existingBanner = {
    id: 0,
    title: "Hero banner",
    subtitle: "",
    description: "",
    offer: "",
    destination_link: "",
    destination_links: [],
    target_section: "hero",
    is_published: 1,
    desktop_image: "https://example.com/hero.webp",
    mobile_image: null,
  };
  const updatedIds = [];
  const deletedIds = [];
  const app = express();
  app.use(express.json());
  app.use("/api/admin/banners", createBannerRouter({
    async getById(id) {
      assert.equal(id, 0);
      return existingBanner;
    },
    async update(id, banner) {
      updatedIds.push(id);
      return { ...existingBanner, ...banner };
    },
    async delete(id) {
      deletedIds.push(id);
      return existingBanner;
    },
  }));
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });
  await new Promise((resolve) => server.once("listening", resolve));

  const token = jwt.sign({ id: 1, role: "admin" }, secret);
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/banners/0`;

  const updateResponse = await fetch(baseUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify({ title: "Updated hero banner" }),
  });
  assert.equal(updateResponse.status, 200);
  assert.deepEqual(updatedIds, [0]);

  const deleteResponse = await fetch(baseUrl, {
    method: "DELETE",
    headers,
  });
  assert.equal(deleteResponse.status, 200);
  assert.deepEqual(deletedIds, [0]);
});
