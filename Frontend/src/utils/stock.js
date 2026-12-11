export const getProductStock = (product, variant = null, size = null) => {
  const totalStock = Number(product?.total_stock ?? 0);
  if (totalStock <= 0) return 0;
  if (variant && size && Object.prototype.hasOwnProperty.call(variant.sizesStock || {}, size)) {
    return Math.min(totalStock, Number(variant.sizesStock[size]) || 0);
  }
  if (variant?.stock != null) return Math.min(totalStock, Number(variant.stock) || 0);
  return totalStock;
};

export const getDefaultProductVariantSelection = (product) => {
  const variants = Array.isArray(product?.variants) ? product.variants : [];

  for (const [variantIndex, variant] of variants.entries()) {
    const sizes = [
      ...(variant.size ? [variant.size] : []),
      ...(Array.isArray(variant.selectedSizes) ? variant.selectedSizes : []),
      ...Object.keys(variant.sizesStock || {}),
    ];
    const sizeOptions = sizes.length ? [...new Set(sizes)] : ["Free Size"];
    const availableSize = sizeOptions.find(
      (size) => getProductStock(product, variant, size) > 0,
    );
    if (availableSize !== undefined) {
      return { variant, variantIndex, size: availableSize };
    }
  }

  const variant = variants[0] || null;
  return {
    variant,
    variantIndex: 0,
    size: variant?.size || variant?.selectedSizes?.[0] ||
      Object.keys(variant?.sizesStock || {})[0] || "Free Size",
  };
};
