function createCartController(cartService) {
  async function getUserId(request) {
    const userId = await cartService.resolveUserId(request.auth?.id, request.auth?.user_id);
    if (!userId) {
      const error = new Error("Your account could not be found. Sign in again.");
      error.status = 401;
      throw error;
    }
    return userId;
  }

  return {
    async list(request, response, next) {
      try {
        return response.json(await cartService.list(await getUserId(request)));
      } catch (error) {
        return next(error);
      }
    },

    async add(request, response, next) {
      try {
        const item = await cartService.add(await getUserId(request), request.body || {});
        return response.status(201).json({ message: "Product added to cart.", item });
      } catch (error) {
        if ([400, 401, 404, 409].includes(error.status)) {
          return response.status(error.status).json({ message: error.message });
        }
        return next(error);
      }
    },

    async updateQuantity(request, response, next) {
      try {
        const item = await cartService.updateQuantity(
          await getUserId(request),
          request.params.itemId,
          request.body?.quantity,
        );
        return response.json({ item });
      } catch (error) {
        if ([400, 404, 409].includes(error.status)) {
          return response.status(error.status).json({ message: error.message });
        }
        return next(error);
      }
    },

    async remove(request, response, next) {
      try {
        const removed = await cartService.remove(await getUserId(request), request.params.itemId);
        if (!removed) return response.status(404).json({ message: "Cart item was not found." });
        return response.status(204).end();
      } catch (error) {
        if (error.status === 400) {
          return response.status(400).json({ message: error.message });
        }
        return next(error);
      }
    },

    async clear(request, response, next) {
      try {
        await cartService.clear(await getUserId(request));
        return response.status(204).end();
      } catch (error) {
        return next(error);
      }
    },
  };
}

module.exports = { createCartController };
