import api from "../../api";

const PRODUCT_PAGE_SIZE = 100;

export async function fetchAllHomeProducts(filters) {
  const products = [];
  let totalPages = 1;

  for (let page = 1; page <= totalPages; page += 1) {
    const response = await api.get("/products", {
      params: { ...filters, page, limit: PRODUCT_PAGE_SIZE },
    });
    const pageProducts = response.data?.products;
    const pageCount = Number(response.data?.pagination?.totalPages);
    if (!Array.isArray(pageProducts) || !Number.isInteger(pageCount) || pageCount < 1) {
      throw new Error("The products response did not contain a valid product page.");
    }

    products.push(...pageProducts);
    totalPages = pageCount;
  }

  return products;
}
