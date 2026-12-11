const { randomUUID } = require("node:crypto");
const mysql = require("mysql2/promise");
const { getDatabaseConfig } = require("../config/db");
const { PRODUCT_SNAPSHOT_FIELDS } = require("./productSnapshotFields");

const FOREIGN_KEY_PARENT_TABLES = [
  "users",
  "products",
  "combos",
  "orders",
  "invoices",
  "dealers",
  "stock_transactions",
  "invoice_items",
  "credit_notes",
  "suppliers",
  "purchase_receipts",
  "purchase_returns",
  "purchase_receipt_items",
];

function createPool() {
  return mysql.createPool(getDatabaseConfig());
}

async function ensureForeignKeyParentId(pool, tableName) {
  const [tableRows] = await pool.execute(
    `SELECT ENGINE, TABLE_TYPE
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [tableName],
  );
  if (!tableRows.length) return;
  if (tableRows[0].TABLE_TYPE !== "BASE TABLE") {
    throw new Error(`Could not initialize foreign keys: ${tableName} is not a base table.`);
  }
  if (tableRows[0].ENGINE !== "InnoDB") {
    await pool.query(`ALTER TABLE \`${tableName}\` ENGINE=InnoDB`);
  }

  const [columns] = await pool.execute(
    `SELECT COLUMN_TYPE, IS_NULLABLE, EXTRA
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'id'`,
    [tableName],
  );
  const idColumn = columns[0];
  if (!idColumn) {
    throw new Error(`Could not initialize foreign keys: ${tableName}.id is missing.`);
  }
  if (!/^(tinyint|smallint|mediumint|int|integer|bigint)(\(\d+\))?( unsigned)?$/i.test(
    idColumn.COLUMN_TYPE,
  )) {
    throw new Error(`Could not initialize foreign keys: unsupported ${tableName}.id type "${idColumn.COLUMN_TYPE}".`);
  }

  const [indexes] = await pool.execute(
    `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [tableName],
  );
  const idUniqueIndexes = new Map();
  for (const index of indexes) {
    if (!idUniqueIndexes.has(index.INDEX_NAME)) {
      idUniqueIndexes.set(index.INDEX_NAME, {
        isUnique: Number(index.NON_UNIQUE) === 0,
        columnCount: 0,
        startsWithId: false,
      });
    }
    const indexDetails = idUniqueIndexes.get(index.INDEX_NAME);
    indexDetails.columnCount += 1;
    indexDetails.startsWithId ||= Number(index.SEQ_IN_INDEX) === 1 && index.COLUMN_NAME === "id";
  }
  const hasUniqueIdIndex = [...idUniqueIndexes.values()].some(
    (index) => index.isUnique && index.columnCount === 1 && index.startsWithId,
  );
  if (idColumn.IS_NULLABLE === "YES") {
    const [nullIdRows] = await pool.execute(
      `SELECT COUNT(*) AS null_count FROM \`${tableName}\` WHERE id IS NULL`,
    );
    if (Number(nullIdRows[0].null_count) > 0) {
      throw new Error(`Could not initialize foreign keys: ${tableName}.id contains NULL values.`);
    }
  }
  if (!hasUniqueIdIndex) {
    const [duplicateIds] = await pool.execute(
      `SELECT id, COUNT(*) AS duplicate_count
       FROM \`${tableName}\`
       GROUP BY id
       HAVING COUNT(*) > 1
       LIMIT 1`,
    );
    if (duplicateIds.length) {
      throw new Error(
        `Could not initialize foreign keys: duplicate ${tableName}.id value "${duplicateIds[0].id}".`,
      );
    }
    const hasPrimaryKey = indexes.some((index) => index.INDEX_NAME === "PRIMARY");
    await pool.query(
      hasPrimaryKey
        ? `ALTER TABLE \`${tableName}\` ADD UNIQUE KEY \`${tableName}_id_unique\` (id)`
        : `ALTER TABLE \`${tableName}\` ADD PRIMARY KEY (id)`,
    );
  }
  if (!/auto_increment/i.test(idColumn.EXTRA || "")) {
    await pool.query(
      `ALTER TABLE \`${tableName}\` MODIFY COLUMN id ${idColumn.COLUMN_TYPE} NOT NULL AUTO_INCREMENT`,
    );
  }
}

async function ensureForeignKeyParentIds(pool) {
  for (const tableName of FOREIGN_KEY_PARENT_TABLES) {
    await ensureForeignKeyParentId(pool, tableName);
  }
}

async function ensureCartItemIds(pool) {
  const [maxIdRows] = await pool.execute(
    "SELECT CAST(COALESCE(MAX(id), 0) AS CHAR) AS max_id FROM `cart`",
  );
  let nextId = BigInt(maxIdRows[0].max_id || "0") + 1n;
  let repairedZeroIds = false;
  while (true) {
    const [updateResult] = await pool.execute(
      "UPDATE `cart` SET id = ? WHERE id = 0 LIMIT 1",
      [nextId.toString()],
    );
    if (Number(updateResult.affectedRows) === 0) break;
    repairedZeroIds = true;
    nextId += 1n;
  }

  await ensureForeignKeyParentId(pool, "cart");
  if (repairedZeroIds) {
    await pool.query("ALTER TABLE `cart` AUTO_INCREMENT = 1");
  }
}

function hasUniqueSingleColumnIndex(indexes, columnName) {
  const indexColumns = new Map();
  for (const index of indexes) {
    if (!indexColumns.has(index.INDEX_NAME)) {
      indexColumns.set(index.INDEX_NAME, {
        isUnique: Number(index.NON_UNIQUE) === 0,
        columnCount: 0,
        startsWithColumn: false,
      });
    }
    const indexDetails = indexColumns.get(index.INDEX_NAME);
    indexDetails.columnCount += 1;
    indexDetails.startsWithColumn ||=
      Number(index.SEQ_IN_INDEX) === 1 && index.COLUMN_NAME === columnName;
  }
  return [...indexColumns.values()].some(
    (index) => index.isUnique && index.columnCount === 1 && index.startsWithColumn,
  );
}

async function migrateCategories(pool) {
  const [tableRows] = await pool.execute(
    `SELECT ENGINE FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories'`,
  );
  if (tableRows[0]?.ENGINE !== "InnoDB") {
    await pool.query("ALTER TABLE categories ENGINE=InnoDB");
  }

  const [invalidCategoryIds] = await pool.execute(
    "SELECT cat_id FROM categories WHERE cat_id IS NULL OR TRIM(cat_id) = '' LIMIT 1",
  );
  if (invalidCategoryIds.length) {
    throw new Error("Could not consolidate categories: a category ID is empty.");
  }

  const [indexes] = await pool.execute(
    `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories'`,
  );
  const needsDeduplication = !hasUniqueSingleColumnIndex(indexes, "id") ||
    !hasUniqueSingleColumnIndex(indexes, "cat_id");

  if (needsDeduplication) {
    const [references] = await pool.execute(
      `SELECT TABLE_NAME, COLUMN_NAME
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
       WHERE REFERENCED_TABLE_SCHEMA = DATABASE()
         AND REFERENCED_TABLE_NAME = 'categories'`,
    );
    if (references.length) {
      throw new Error("Could not consolidate categories while other tables reference category IDs.");
    }

    const connection = await pool.getConnection();
    try {
      await connection.query(`
        CREATE TEMPORARY TABLE categories_deduplicated (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          cat_id VARCHAR(64) NOT NULL UNIQUE,
          name VARCHAR(191) NOT NULL,
          description TEXT NULL,
          subcategory JSON NOT NULL,
          images JSON NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'Active',
          user_id VARCHAR(255) NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      await connection.beginTransaction();
      await connection.query(`
        INSERT INTO categories_deduplicated
          (cat_id, name, description, subcategory, images, status, user_id, created_at, updated_at)
        SELECT cat_id, name, description, subcategory, images, status, user_id, created_at, updated_at
        FROM (
          SELECT categories.*,
                 ROW_NUMBER() OVER (
                   PARTITION BY cat_id
                   ORDER BY COALESCE(JSON_LENGTH(images), 0) DESC,
                            updated_at DESC, created_at DESC, id DESC
                 ) AS category_rank
          FROM categories
        ) AS ranked_categories
        WHERE category_rank = 1
      `);
      await connection.query("DELETE FROM categories");
      await connection.query(`
        INSERT INTO categories
          (id, cat_id, name, description, subcategory, images, status, user_id, created_at, updated_at)
        SELECT id, cat_id, name, description, subcategory, images, status, user_id, created_at, updated_at
        FROM categories_deduplicated
      `);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      try {
        await connection.query("DROP TEMPORARY TABLE IF EXISTS categories_deduplicated");
      } finally {
        connection.release();
      }
    }
  }

  const [categoryColumns] = await pool.execute(
    `SELECT COLUMN_TYPE, EXTRA
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories' AND COLUMN_NAME = 'id'`,
  );
  if (!categoryColumns.length) {
    throw new Error("Could not initialize categories: categories.id is missing.");
  }
  const [categoryIndexes] = await pool.execute(
    `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories'`,
  );
  if (!hasUniqueSingleColumnIndex(categoryIndexes, "id")) {
    const hasPrimaryKey = categoryIndexes.some((index) => index.INDEX_NAME === "PRIMARY");
    await pool.query(
      hasPrimaryKey
        ? "ALTER TABLE categories ADD UNIQUE KEY categories_id_unique (id)"
        : "ALTER TABLE categories ADD PRIMARY KEY (id)",
    );
  }
  if (!/auto_increment/i.test(categoryColumns[0].EXTRA || "")) {
    await pool.query(
      `ALTER TABLE categories MODIFY COLUMN id ${categoryColumns[0].COLUMN_TYPE} NOT NULL AUTO_INCREMENT`,
    );
  }
  if (!hasUniqueSingleColumnIndex(categoryIndexes, "cat_id")) {
    await pool.query("ALTER TABLE categories ADD UNIQUE KEY categories_cat_id_unique (cat_id)");
  }
}

async function migrateAppSeedHistory(pool) {
  const [tableRows] = await pool.execute(
    `SELECT ENGINE FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_seed_history'`,
  );
  if (tableRows[0]?.ENGINE !== "InnoDB") {
    await pool.query("ALTER TABLE app_seed_history ENGINE=InnoDB");
  }

  const [indexes] = await pool.execute(
    `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_seed_history'`,
  );
  if (!hasUniqueSingleColumnIndex(indexes, "seed_key")) {
    const [duplicateKeys] = await pool.execute(
      `SELECT seed_key
       FROM app_seed_history
       GROUP BY seed_key
       HAVING COUNT(*) > 1
       LIMIT 1`,
    );
    if (duplicateKeys.length) {
      const connection = await pool.getConnection();
      try {
        await connection.query(`
          CREATE TEMPORARY TABLE app_seed_history_deduplicated (
            seed_key VARCHAR(100) NOT NULL PRIMARY KEY,
            seeded_at TIMESTAMP NOT NULL
          ) ENGINE=InnoDB
        `);
        await connection.beginTransaction();
        await connection.query(`
          INSERT INTO app_seed_history_deduplicated (seed_key, seeded_at)
          SELECT seed_key, MAX(seeded_at)
          FROM app_seed_history
          GROUP BY seed_key
        `);
        await connection.query("DELETE FROM app_seed_history");
        await connection.query(`
          INSERT INTO app_seed_history (seed_key, seeded_at)
          SELECT seed_key, seeded_at FROM app_seed_history_deduplicated
        `);
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        try {
          await connection.query("DROP TEMPORARY TABLE IF EXISTS app_seed_history_deduplicated");
        } finally {
          connection.release();
        }
      }
    }

    const hasPrimaryKey = indexes.some((index) => index.INDEX_NAME === "PRIMARY");
    await pool.query(
      hasPrimaryKey
        ? "ALTER TABLE app_seed_history ADD UNIQUE KEY app_seed_history_seed_key_unique (seed_key)"
        : "ALTER TABLE app_seed_history ADD PRIMARY KEY (seed_key)",
    );
  }
}

async function migrateProductStock(pool) {
  const [productStockTables] = await pool.execute(
    `SELECT ENGINE
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_stock'`,
  );
  if (productStockTables[0]?.ENGINE !== "InnoDB") {
    await pool.query("ALTER TABLE product_stock ENGINE=InnoDB");
  }

  const [orphanRows] = await pool.execute(
    `SELECT product_stock.product_id
     FROM product_stock
     LEFT JOIN products ON products.id = product_stock.product_id
     WHERE products.id IS NULL
     LIMIT 1`,
  );
  if (orphanRows.length) {
    throw new Error(
      `Could not consolidate product stock: product ${orphanRows[0].product_id} does not exist.`,
    );
  }

  const [duplicateRows] = await pool.execute(
    `SELECT product_id
     FROM product_stock
     GROUP BY product_id
     HAVING COUNT(*) > 1
     LIMIT 1`,
  );
  if (duplicateRows.length) {
    const connection = await pool.getConnection();
    try {
      await connection.query(`
        CREATE TEMPORARY TABLE product_stock_deduplicated (
          product_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
          available_stock INT NOT NULL,
          reserved_stock INT UNSIGNED NOT NULL,
          damaged_stock INT UNSIGNED NOT NULL,
          minimum_stock INT UNSIGNED NOT NULL,
          stock_type VARCHAR(32) NOT NULL,
          deduction_rule VARCHAR(16) NOT NULL,
          updated_at TIMESTAMP NOT NULL
        ) ENGINE=InnoDB
      `);
      await connection.beginTransaction();
      await connection.query(`
        INSERT INTO product_stock_deduplicated
          (product_id, available_stock, reserved_stock, damaged_stock, minimum_stock,
           stock_type, deduction_rule, updated_at)
        SELECT product_id, available_stock, reserved_stock, damaged_stock, minimum_stock,
               stock_type, deduction_rule, updated_at
        FROM (
          SELECT product_stock.*,
                 ROW_NUMBER() OVER (
                   PARTITION BY product_stock.product_id
                   ORDER BY (product_stock.available_stock = products.total_stock) DESC,
                            product_stock.updated_at DESC,
                            product_stock.stock_type DESC,
                            product_stock.deduction_rule DESC,
                            product_stock.reserved_stock DESC,
                            product_stock.damaged_stock DESC,
                            product_stock.minimum_stock DESC
                 ) AS stock_rank
          FROM product_stock
          INNER JOIN products ON products.id = product_stock.product_id
        ) AS ranked_product_stock
        WHERE stock_rank = 1
      `);
      await connection.query("DELETE FROM product_stock");
      await connection.query(`
        INSERT INTO product_stock
          (product_id, available_stock, reserved_stock, damaged_stock, minimum_stock,
           stock_type, deduction_rule, updated_at)
        SELECT product_id, available_stock, reserved_stock, damaged_stock, minimum_stock,
               stock_type, deduction_rule, updated_at
        FROM product_stock_deduplicated
      `);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      try {
        await connection.query("DROP TEMPORARY TABLE IF EXISTS product_stock_deduplicated");
      } finally {
        connection.release();
      }
    }
  }

  const [productStockIndexes] = await pool.execute(
    `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_stock'`,
  );
  const productIdIndexes = new Map();
  for (const index of productStockIndexes) {
    if (!productIdIndexes.has(index.INDEX_NAME)) {
      productIdIndexes.set(index.INDEX_NAME, {
        isUnique: Number(index.NON_UNIQUE) === 0,
        columnCount: 0,
        startsWithProductId: false,
      });
    }
    const indexDetails = productIdIndexes.get(index.INDEX_NAME);
    indexDetails.columnCount += 1;
    indexDetails.startsWithProductId ||=
      Number(index.SEQ_IN_INDEX) === 1 && index.COLUMN_NAME === "product_id";
  }
  const hasUniqueProductIdIndex = [...productIdIndexes.values()].some(
    (index) => index.isUnique && index.columnCount === 1 && index.startsWithProductId,
  );
  if (!hasUniqueProductIdIndex) {
    const hasPrimaryKey = productStockIndexes.some((index) => index.INDEX_NAME === "PRIMARY");
    await pool.query(
      hasPrimaryKey
        ? "ALTER TABLE product_stock ADD UNIQUE KEY product_stock_product_id_unique (product_id)"
        : "ALTER TABLE product_stock ADD PRIMARY KEY (product_id)",
    );
  }

  const [productStockForeignKeys] = await pool.execute(
    `SELECT CONSTRAINT_NAME
     FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_stock'
       AND COLUMN_NAME = 'product_id' AND REFERENCED_TABLE_NAME = 'products'`,
  );
  if (!productStockForeignKeys.length) {
    await pool.query(
      `ALTER TABLE product_stock
       ADD CONSTRAINT product_stock_product_fk
       FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE`,
    );
  }
  if (!productStockIndexes.some((index) => index.INDEX_NAME === "product_stock_alert_idx")) {
    await pool.query(
      "ALTER TABLE product_stock ADD KEY product_stock_alert_idx (available_stock, minimum_stock)",
    );
  }
}

function parseLegacyOrderItems(value, orderId) {
  let items = value;
  if (typeof items === "string") {
    try {
      items = JSON.parse(items);
    } catch (error) {
      throw new Error(`Could not migrate items for order ${orderId}: ${error.message}`);
    }
  }
  if (!Array.isArray(items)) {
    throw new Error(`Could not migrate items for order ${orderId}: expected a JSON array.`);
  }
  return items;
}

function normalizeLegacyOrderItem(item, orderId, index) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error(`Could not migrate item ${index + 1} for order ${orderId}: invalid item data.`);
  }

  const productName = String(item.product_name || item.name || "").trim();
  const price = Number(item.price);
  const quantity = Number(item.quantity);
  const total = Number(item.total ?? price * quantity);
  if (!productName || !Number.isFinite(price) || price < 0 ||
      !Number.isSafeInteger(quantity) || quantity < 1 ||
      !Number.isFinite(total) || total < 0) {
    throw new Error(`Could not migrate item ${index + 1} for order ${orderId}: invalid item fields.`);
  }

  const productId = Number(item.product_id);
  return [
    orderId,
    Number.isSafeInteger(productId) && productId > 0 ? productId : null,
    productName.slice(0, 191),
    price,
    quantity,
    total,
    String(item.variant_color || "").slice(0, 100),
    String(item.variant_size || "").slice(0, 100),
    typeof item.image === "string" ? item.image : null,
  ];
}

function parseFavoriteValue(value) {
  if (value == null) return null;
  if (typeof value === "object") return value;
  return JSON.parse(value);
}

function getFavoriteProductData(row) {
  const savedDetails = parseFavoriteValue(row.product_details);
  const currentDetails = parseFavoriteValue(row.product_data);
  const product = {
    ...(currentDetails && typeof currentDetails === "object" ? currentDetails : {}),
    ...(savedDetails && typeof savedDetails === "object" ? savedDetails : {}),
  };
  const specifications = product.specifications || {};
  const shipping = product.shipping || {};
  Object.assign(product, {
    name: product.name || row.product_name || row.name,
    product_code: product.product_code || row.product_code,
    category: product.category || row.category,
    subcategory: product.subcategory || row.subcategory,
    mrp: product.mrp ?? row.mrp,
    offer: product.offer ?? row.offer,
    offer_type: product.offer_type || row.offer_type,
    offer_price: product.offer_price ?? row.offer_price,
    selling_price: product.selling_price ?? row.selling_price,
    total_stock: product.total_stock ?? row.available_stock ?? row.total_stock,
    available_stock: product.available_stock ?? row.available_stock ?? row.total_stock,
    reserved_stock: product.reserved_stock ?? row.reserved_stock,
    damaged_stock: product.damaged_stock ?? row.damaged_stock,
    minimum_stock: product.minimum_stock ?? row.minimum_stock,
    stock_type: product.stock_type || row.stock_type,
    deduction_rule: product.deduction_rule || row.deduction_rule,
    material_type: product.material_type || specifications.materialType,
    wood_type: product.wood_type || specifications.woodType,
    colour: product.colour || specifications.colour,
    finish_type: product.finish_type || specifications.finishType,
    height: product.height ?? specifications.height,
    width: product.width ?? specifications.width,
    depth: product.depth ?? specifications.depth,
    weight: product.weight ?? specifications.weight,
    seating_capacity: product.seating_capacity ?? specifications.seatingCapacity,
    doors: product.doors ?? specifications.doors,
    drawers: product.drawers ?? specifications.drawers,
    mattress_size: product.mattress_size || specifications.mattressSize,
    warranty_period: product.warranty_period || specifications.warrantyPeriod,
    country_of_origin: product.country_of_origin || specifications.countryOfOrigin,
    package_length: product.package_length ?? shipping.packageLength,
    package_width: product.package_width ?? shipping.packageWidth,
    package_height: product.package_height ?? shipping.packageHeight,
    delivery_available: product.delivery_available ?? shipping.deliveryAvailable,
    delivery_charges: product.delivery_charges ?? shipping.deliveryCharges,
    free_delivery: product.free_delivery ?? shipping.freeDelivery,
    estimated_delivery_days: product.estimated_delivery_days ?? shipping.estimatedDeliveryDays,
    assembly_required: product.assembly_required ?? shipping.assemblyRequired,
    installation_available: product.installation_available ?? shipping.installationAvailable,
    return_policy: product.return_policy || shipping.returnPolicy,
    image: row.saved_image || (typeof product.image === "string" && product.image) || (
      Array.isArray(product.images)
        ? product.images[Number(product.main_image_index) || 0] || product.images[0]
        : null
    ),
  });
  return product;
}

async function migrateFavoriteDetails(pool) {
  const [columnRows] = await pool.execute(
    `SELECT COLUMN_NAME, IS_NULLABLE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wishlist'`,
  );
  const existingColumns = new Set(columnRows.map((column) => column.COLUMN_NAME));
  const favoriteColumns = [
    ["product_name", "VARCHAR(191) NULL"],
    ...PRODUCT_SNAPSHOT_FIELDS.filter(([column]) => column !== "product_name")
      .map(([column, type]) => [column, `${type} NULL`]),
    ["created_at", "TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP"],
    ["updated_at", "TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"],
    ["created_by", "VARCHAR(255) NULL"],
    ["updated_by", "VARCHAR(255) NULL"],
  ];
  let migrationNeeded = columnRows.some(
    (column) => column.COLUMN_NAME === "product_name" && column.IS_NULLABLE === "YES",
  );
  for (const [column, definition] of favoriteColumns) {
    if (!existingColumns.has(column)) {
      await pool.query(`ALTER TABLE \`wishlist\` ADD COLUMN ${column} ${definition}`);
      migrationNeeded = true;
    }
  }

  const hasLegacyDetails = existingColumns.has("product_details");
  if (hasLegacyDetails || migrationNeeded) {
    const savedDetailsColumn = hasLegacyDetails ? "favorites.product_details" : "NULL";
    const savedNameColumn = existingColumns.has("product_name") ? "favorites.product_name" : "NULL";
    const [rows] = await pool.execute(
      `SELECT favorites.user_id, favorites.product_id,
              ${savedNameColumn} AS product_name,
              ${savedDetailsColumn} AS product_details,
              favorites.image AS saved_image,
              p.product_code, p.name, p.category, p.subcategory, p.mrp, p.offer,
              p.offer_type, p.offer_price, p.selling_price, p.total_stock, p.rating,
              p.status, p.product_data, p.created_at AS product_created_at,
              p.updated_at AS product_updated_at,
              ps.available_stock, ps.reserved_stock, ps.damaged_stock, ps.minimum_stock,
              ps.stock_type, ps.deduction_rule
       FROM \`wishlist\` favorites
       INNER JOIN products p ON p.id = favorites.product_id
       LEFT JOIN product_stock ps ON ps.product_id = p.id`,
    );

    for (const row of rows) {
      const product = getFavoriteProductData(row);
      const values = PRODUCT_SNAPSHOT_FIELDS.map(([, , key]) => {
        const value = product[key];
        return value === "" || value == null ? null : value;
      });
      const columns = PRODUCT_SNAPSHOT_FIELDS.map(([column]) => column);
      const assignments = columns.map((column) => `${column} = ?`).join(", ");
      await pool.execute(
        `UPDATE \`wishlist\`
         SET ${assignments}, created_by = COALESCE(created_by, user_id),
             updated_by = COALESCE(updated_by, user_id)
         WHERE user_id = ? AND product_id = ?`,
        [...values, row.user_id, row.product_id],
      );
    }
  }

  if (hasLegacyDetails) {
    await pool.query("ALTER TABLE `wishlist` DROP COLUMN product_details");
  }
  const productNameColumn = columnRows.find((column) => column.COLUMN_NAME === "product_name");
  if (!productNameColumn || productNameColumn.IS_NULLABLE === "YES") {
    await pool.query(
      "ALTER TABLE `wishlist` MODIFY COLUMN product_name VARCHAR(191) NOT NULL",
    );
  }
}

async function migratePrimaryImages(pool) {
  const [tables] = await pool.execute(
    `SELECT TABLE_NAME
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME IN ('user_favorite_images', 'user_cart_images')`,
  );
  const existingTables = new Set(tables.map((table) => table.TABLE_NAME));

  if (existingTables.has("user_favorite_images")) {
    const [images] = await pool.execute(
      `SELECT user_id, product_id, image_url
       FROM user_favorite_images
       ORDER BY user_id, product_id, image_index`,
    );
    const migratedFavorites = new Set();
    for (const image of images) {
      const key = `${image.user_id}:${image.product_id}`;
      if (migratedFavorites.has(key)) continue;
      migratedFavorites.add(key);
      await pool.execute(
        `UPDATE \`wishlist\`
         SET image = COALESCE(image, ?)
         WHERE user_id = ? AND product_id = ?`,
        [image.image_url, image.user_id, image.product_id],
      );
    }
  }

  if (existingTables.has("user_cart_images")) {
    const [images] = await pool.execute(
      `SELECT cart_item_id, image_url
       FROM user_cart_images
       ORDER BY cart_item_id, image_index`,
    );
    const migratedCartItems = new Set();
    for (const image of images) {
      if (migratedCartItems.has(image.cart_item_id)) continue;
      migratedCartItems.add(image.cart_item_id);
      await pool.execute(
        `UPDATE \`cart\`
         SET image = COALESCE(image, ?), cart_image = COALESCE(cart_image, ?)
         WHERE id = ?`,
        [image.image_url, image.image_url, image.cart_item_id],
      );
    }
  }
}

async function migrateLegacyOrderDetails(pool) {
  const [columns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'`,
  );
  const existingColumns = new Set(columns.map((column) => column.COLUMN_NAME));
  const addressColumns = ["address", "street_address", "city", "district", "state", "country", "zip_code"];
  const requiredAddressColumns = ["street_address", "city", "state", "zip_code"];
  const hasLegacyAddress = requiredAddressColumns.every((column) => existingColumns.has(column));
  const hasLegacyItems = existingColumns.has("items");
  if (!hasLegacyAddress && !hasLegacyItems) return;

  const selectedColumns = ["id"];
  if (hasLegacyAddress) {
    selectedColumns.push(...addressColumns.filter((column) => existingColumns.has(column)));
    selectedColumns.push(
      ...["user_id", "customer_name", "customer_email", "customer_phone"]
        .filter((column) => existingColumns.has(column)),
    );
  }
  if (hasLegacyItems) selectedColumns.push("items");
  const [legacyOrders] = await pool.query(
    `SELECT ${selectedColumns.join(", ")} FROM orders`,
  );

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const order of legacyOrders) {
      if (hasLegacyAddress) {
        const [existingAddresses] = await connection.execute(
          "SELECT order_id FROM `address` WHERE order_id = ? LIMIT 1",
          [order.id],
        );
        if (!existingAddresses.length) {
          const streetAddress = String(order.street_address || order.address || "").trim();
          const city = String(order.city || "").trim();
          const state = String(order.state || "").trim();
          const zipCode = String(order.zip_code || "").trim();
          if (!streetAddress || !city || !state || !zipCode) {
            throw new Error(`Could not migrate address for order ${order.id}: required address fields are missing.`);
          }
          await connection.execute(
            `INSERT INTO \`address\`
             (order_id, user_id, customer_name, customer_email, customer_phone, address,
              street_address, city, district, state, country, zip_code)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              order.id,
              order.user_id || null,
              order.customer_name,
              order.customer_email || null,
              order.customer_phone,
              order.address || streetAddress,
              streetAddress,
              city,
              order.district || null,
              state,
              order.country || "India",
              zipCode,
            ],
          );
        }
      }

      if (hasLegacyItems) {
        const items = parseLegacyOrderItems(order.items, order.id);
        const [existingItems] = await connection.execute(
          "SELECT COUNT(*) AS item_count FROM order_items WHERE order_id = ?",
          [order.id],
        );
        const itemCount = Number(existingItems[0].item_count);
        if (itemCount && itemCount !== items.length) {
          throw new Error(`Could not migrate items for order ${order.id}: stored item counts do not match.`);
        }
        if (!itemCount) {
          for (const [index, item] of items.entries()) {
            await connection.execute(
              `INSERT INTO order_items
               (order_id, product_id, product_name, price, quantity, total, variant_color, variant_size, image)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              normalizeLegacyOrderItem(item, order.id, index),
            );
          }
        }
      }
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  const columnsToDrop = [];
  if (hasLegacyAddress) {
    for (const column of addressColumns) {
      if (existingColumns.has(column)) columnsToDrop.push(column);
    }
    const [missingAddresses] = await pool.execute(
      `SELECT orders.id
       FROM orders
       LEFT JOIN \`address\` ON \`address\`.order_id = orders.id
       WHERE \`address\`.order_id IS NULL
       LIMIT 1`,
    );
    if (missingAddresses.length) {
      throw new Error(`Order address migration is incomplete for order ${missingAddresses[0].id}.`);
    }
  }
  if (hasLegacyItems) columnsToDrop.push("items");
  if (columnsToDrop.length) {
    await pool.query(`ALTER TABLE orders ${columnsToDrop.map((column) => `DROP COLUMN ${column}`).join(", ")}`);
  }
}

async function initializeDatabase(pool) {
  const [addressTableRows] = await pool.execute(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('address', 'order_addresses')`,
  );
  const addressTableNames = new Set(addressTableRows.map((table) => table.TABLE_NAME));
  if (addressTableNames.has("address") && addressTableNames.has("order_addresses")) {
    throw new Error("Both address and order_addresses tables exist; resolve the duplicate tables before starting the backend.");
  }
  if (addressTableNames.has("order_addresses")) {
    await pool.query("RENAME TABLE order_addresses TO `address`");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id VARCHAR(255) NOT NULL UNIQUE,
      username VARCHAR(120) NOT NULL,
      email VARCHAR(191) NOT NULL,
      phone VARCHAR(32) NULL,
      date_of_birth DATE NULL,
      profile_image VARCHAR(255) NULL,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(32) NOT NULL DEFAULT 'customer',
      status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      deleted_at TIMESTAMP NULL,
      UNIQUE KEY users_email_unique (email),
      UNIQUE KEY users_phone_unique (phone)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await ensureForeignKeyParentIds(pool);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS categories (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      cat_id VARCHAR(64) NOT NULL UNIQUE,
      name VARCHAR(191) NOT NULL,
      description TEXT NULL,
      subcategory JSON NOT NULL,
      images JSON NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'Active',
      user_id VARCHAR(255) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await migrateCategories(pool);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS banners (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(191) NOT NULL,
      image_url VARCHAR(512) NOT NULL,
      link_url VARCHAR(2048) NULL,
      status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY banners_status_order_idx (status, sort_order)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS banners (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(160) NOT NULL,
      subtitle VARCHAR(240) NOT NULL DEFAULT '',
      description TEXT NULL,
      offer VARCHAR(80) NOT NULL DEFAULT '',
      destination_link VARCHAR(2048) NOT NULL DEFAULT '',
      destination_links JSON NULL,
      target_section ENUM('hero', 'offers') NOT NULL DEFAULT 'hero',
      is_published TINYINT(1) NOT NULL DEFAULT 1,
      desktop_image VARCHAR(512) NOT NULL,
      mobile_image VARCHAR(512) NULL,
      image_url VARCHAR(512) NOT NULL DEFAULT '',
      link_url VARCHAR(2048) NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'Active',
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY banners_published_target_idx (is_published, target_section)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [bannerColumnRows] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'banners'`,
  );
  const existingBannerColumns = new Set(bannerColumnRows.map((column) => column.COLUMN_NAME));
  const bannerMigrations = [
    ["subtitle", "ALTER TABLE banners ADD COLUMN subtitle VARCHAR(240) NOT NULL DEFAULT ''"],
    ["description", "ALTER TABLE banners ADD COLUMN description TEXT NULL"],
    ["offer", "ALTER TABLE banners ADD COLUMN offer VARCHAR(80) NOT NULL DEFAULT ''"],
    ["destination_link", "ALTER TABLE banners ADD COLUMN destination_link VARCHAR(2048) NOT NULL DEFAULT ''"],
    ["destination_links", "ALTER TABLE banners ADD COLUMN destination_links JSON NULL"],
    ["target_section", "ALTER TABLE banners ADD COLUMN target_section ENUM('hero', 'offers') NOT NULL DEFAULT 'hero'"],
    ["is_published", "ALTER TABLE banners ADD COLUMN is_published TINYINT(1) NOT NULL DEFAULT 1"],
    ["desktop_image", "ALTER TABLE banners ADD COLUMN desktop_image VARCHAR(512) NULL"],
    ["mobile_image", "ALTER TABLE banners ADD COLUMN mobile_image VARCHAR(512) NULL"],
    ["image_url", "ALTER TABLE banners ADD COLUMN image_url VARCHAR(512) NOT NULL DEFAULT ''"],
    ["link_url", "ALTER TABLE banners ADD COLUMN link_url VARCHAR(2048) NULL"],
    ["status", "ALTER TABLE banners ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'Active'"],
    ["sort_order", "ALTER TABLE banners ADD COLUMN sort_order INT NOT NULL DEFAULT 0"],
  ];
  for (const [column, statement] of bannerMigrations) {
    if (!existingBannerColumns.has(column)) {
      await pool.query(statement);
    }
  }
  const [offerColumnRows] = await pool.execute(
    `SELECT CHARACTER_MAXIMUM_LENGTH
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'banners' AND COLUMN_NAME = 'offer'`,
  );
  if (Number(offerColumnRows[0]?.CHARACTER_MAXIMUM_LENGTH) < 80) {
    await pool.query("ALTER TABLE banners MODIFY COLUMN offer VARCHAR(80) NOT NULL DEFAULT ''");
  }
  await pool.query(
    `UPDATE banners
     SET desktop_image = image_url
     WHERE (desktop_image IS NULL OR desktop_image = '') AND image_url <> ''`,
  );
  await pool.query(
    `UPDATE banners
     SET destination_link = COALESCE(link_url, '')
     WHERE destination_link = '' AND link_url IS NOT NULL AND link_url <> ''`,
  );
  await pool.query(
    `UPDATE banners
     SET destination_links = JSON_ARRAY(JSON_OBJECT('label', 'Shop now', 'url', destination_link))
     WHERE destination_links IS NULL AND destination_link <> ''`,
  );
  await pool.query(
    `UPDATE banners
     SET is_published = CASE WHEN status = 'Inactive' THEN 0 ELSE 1 END`,
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      product_code VARCHAR(128) NULL,
      name VARCHAR(191) NOT NULL,
      category VARCHAR(191) NOT NULL,
      subcategory VARCHAR(191) NULL,
      mrp DECIMAL(12,2) NOT NULL,
      offer DECIMAL(12,2) NOT NULL DEFAULT 0,
      offer_type VARCHAR(32) NOT NULL DEFAULT 'Percentage',
      offer_price DECIMAL(12,2) NOT NULL,
      selling_price DECIMAL(12,2) NOT NULL,
      total_stock INT NOT NULL DEFAULT 0,
      rating DECIMAL(2,1) NOT NULL DEFAULT 5.0,
      status VARCHAR(32) NOT NULL DEFAULT 'Active',
      product_data JSON NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY products_product_code_unique (product_code),
      KEY products_category_idx (category),
      KEY products_status_stock_idx (status, total_stock),
      KEY products_name_idx (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS combos (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      legacy_product_id BIGINT UNSIGNED NULL,
      combo_code VARCHAR(128) NULL,
      name VARCHAR(191) NOT NULL,
      category VARCHAR(191) NOT NULL,
      subcategory VARCHAR(191) NULL,
      mrp DECIMAL(12,2) NOT NULL,
      offer DECIMAL(12,2) NOT NULL DEFAULT 0,
      offer_type VARCHAR(32) NOT NULL DEFAULT 'Percentage',
      offer_price DECIMAL(12,2) NOT NULL,
      selling_price DECIMAL(12,2) NOT NULL,
      total_stock INT NOT NULL DEFAULT 0,
      rating DECIMAL(2,1) NOT NULL DEFAULT 5.0,
      status VARCHAR(32) NOT NULL DEFAULT 'Active',
      combo_data JSON NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY combos_legacy_product_unique (legacy_product_id),
      UNIQUE KEY combos_combo_code_unique (combo_code),
      KEY combos_status_idx (status),
      KEY combos_name_idx (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS combo_favorites (
      user_id VARCHAR(255) NOT NULL,
      combo_id BIGINT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, combo_id),
      KEY combo_favorites_combo_idx (combo_id),
      CONSTRAINT combo_favorites_user_fk
        FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [comboTableRows] = await pool.execute(
    `SELECT TABLE_NAME, ENGINE
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('combos', 'combo_favorites')`,
  );
  for (const table of comboTableRows) {
    if (table.ENGINE !== "InnoDB") {
      await pool.query(`ALTER TABLE \`${table.TABLE_NAME}\` ENGINE=InnoDB`);
    }
  }
  const [comboIdColumns] = await pool.execute(
    `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, EXTRA
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND ((TABLE_NAME = 'combos' AND COLUMN_NAME = 'id')
         OR (TABLE_NAME = 'combo_favorites' AND COLUMN_NAME = 'combo_id'))`,
  );
  const comboIdColumn = comboIdColumns.find(
    (column) => column.TABLE_NAME === "combos" && column.COLUMN_NAME === "id",
  );
  const favoriteComboIdColumn = comboIdColumns.find(
    (column) => column.TABLE_NAME === "combo_favorites" && column.COLUMN_NAME === "combo_id",
  );
  if (!comboIdColumn || !favoriteComboIdColumn) {
    throw new Error("Could not initialize combo favorites: the combo ID column is missing.");
  }
  if (!/^(tinyint|smallint|mediumint|int|integer|bigint)(\(\d+\))?( unsigned)?$/i.test(
    comboIdColumn.COLUMN_TYPE,
  )) {
    throw new Error(`Could not initialize combo favorites: unsupported combos.id type "${comboIdColumn.COLUMN_TYPE}".`);
  }
  if (favoriteComboIdColumn.COLUMN_TYPE.toLowerCase() !== comboIdColumn.COLUMN_TYPE.toLowerCase()) {
    await pool.query(
      `ALTER TABLE combo_favorites MODIFY COLUMN combo_id ${comboIdColumn.COLUMN_TYPE} NOT NULL`,
    );
  }
  const [comboFavoriteIndexes] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'combo_favorites'
       AND SEQ_IN_INDEX = 1`,
  );
  if (!comboFavoriteIndexes.some((index) => index.COLUMN_NAME === "combo_id")) {
    await pool.query("ALTER TABLE combo_favorites ADD KEY combo_favorites_combo_idx (combo_id)");
  }
  const [comboFavoriteForeignKeys] = await pool.execute(
    `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'combo_favorites'
       AND COLUMN_NAME = 'combo_id' AND REFERENCED_TABLE_NAME = 'combos'`,
  );
  if (!comboFavoriteForeignKeys.length) {
    await pool.query(
      `ALTER TABLE combo_favorites ADD CONSTRAINT combo_favorites_combo_fk
       FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE CASCADE`,
    );
  }
  await pool.query(`
    INSERT IGNORE INTO combos
      (legacy_product_id, combo_code, name, category, subcategory, mrp, offer, offer_type,
       offer_price, selling_price, total_stock, rating, status, combo_data)
    SELECT p.id, p.product_code, p.name, p.category, p.subcategory, p.mrp, p.offer,
           p.offer_type, p.offer_price, p.selling_price, p.total_stock, p.rating, p.status,
           p.product_data
    FROM products p
    WHERE JSON_UNQUOTE(JSON_EXTRACT(p.product_data, '$.product_type')) = 'Combo Product'
      AND NOT EXISTS (
        SELECT 1 FROM combos existing_combo WHERE existing_combo.legacy_product_id = p.id
      )
  `);
  const [wishlistTableRows] = await pool.execute(
    `SELECT TABLE_NAME
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('user_favorites', 'wishlist')`,
  );
  const wishlistTableNames = new Set(wishlistTableRows.map((table) => table.TABLE_NAME));
  if (wishlistTableNames.has("wishlist") && wishlistTableNames.has("user_favorites")) {
    throw new Error("Both wishlist and user_favorites tables exist; resolve the duplicate tables before starting the backend.");
  }
  if (wishlistTableNames.has("user_favorites")) {
    await pool.query("RENAME TABLE user_favorites TO `wishlist`");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`wishlist\` (
      user_id VARCHAR(255) NOT NULL,
      product_id BIGINT UNSIGNED NOT NULL,
      ${PRODUCT_SNAPSHOT_FIELDS.map(([column, type]) => `${column} ${type} ${column === "product_name" ? "NOT NULL" : "NULL"}`).join(",\n      ")},
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      created_by VARCHAR(255) NULL,
      updated_by VARCHAR(255) NULL,
      PRIMARY KEY (user_id, product_id),
      KEY user_favorites_product_idx (product_id),
      CONSTRAINT user_favorites_user_fk
        FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
      CONSTRAINT user_favorites_product_fk
        FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [cartTableRows] = await pool.execute(
    `SELECT TABLE_NAME
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('user_cart_items', 'cart')`,
  );
  const cartTableNames = new Set(cartTableRows.map((table) => table.TABLE_NAME));
  if (cartTableNames.has("cart") && cartTableNames.has("user_cart_items")) {
    throw new Error("Both cart and user_cart_items tables exist; resolve the duplicate tables before starting the backend.");
  }
  if (cartTableNames.has("user_cart_items")) {
    await pool.query("RENAME TABLE user_cart_items TO `cart`");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`cart\` (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id VARCHAR(255) NOT NULL,
      product_id BIGINT UNSIGNED NULL,
      combo_id BIGINT UNSIGNED NULL,
      combo_snapshot JSON NULL,
      variant_color VARCHAR(100) NOT NULL DEFAULT '',
      variant_size VARCHAR(100) NOT NULL DEFAULT '',
      cart_image VARCHAR(2048) NULL,
      ${PRODUCT_SNAPSHOT_FIELDS.map(([column, type]) => `${column} ${type} ${column === "product_name" ? "NOT NULL" : "NULL"}`).join(",\n      ")},
      price DECIMAL(12,2) NOT NULL,
      quantity INT UNSIGNED NOT NULL,
      total_price DECIMAL(14,2) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      created_by VARCHAR(255) NULL,
      updated_by VARCHAR(255) NULL,
      UNIQUE KEY user_cart_product_variant_unique (user_id, product_id, variant_color, variant_size),
      UNIQUE KEY user_cart_combo_unique (user_id, combo_id),
      KEY user_cart_user_created_idx (user_id, created_at),
      CONSTRAINT user_cart_user_fk FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
      CONSTRAINT user_cart_product_fk FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      CONSTRAINT user_cart_combo_fk FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await ensureCartItemIds(pool);
  const [cartColumnRows] = await pool.execute(
    `SELECT COLUMN_NAME, IS_NULLABLE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cart'`,
  );
  const cartColumns = new Set(cartColumnRows.map((column) => column.COLUMN_NAME));
  if (!cartColumns.has("combo_id")) {
    await pool.query("ALTER TABLE `cart` ADD COLUMN combo_id BIGINT UNSIGNED NULL AFTER product_id");
  }
  if (!cartColumns.has("combo_snapshot")) {
    await pool.query("ALTER TABLE `cart` ADD COLUMN combo_snapshot JSON NULL AFTER combo_id");
  }
  const productIdColumn = cartColumnRows.find((column) => column.COLUMN_NAME === "product_id");
  if (productIdColumn && productIdColumn.IS_NULLABLE !== "YES") {
    await pool.query("ALTER TABLE `cart` MODIFY COLUMN product_id BIGINT UNSIGNED NULL");
  }
  if (!cartColumns.has("cart_image")) {
    await pool.query("ALTER TABLE `cart` ADD COLUMN cart_image VARCHAR(2048) NULL");
  }
  if (!cartColumns.has("image")) {
    await pool.query("ALTER TABLE `cart` ADD COLUMN image VARCHAR(2048) NULL");
  }
  const [cartIndexes] = await pool.execute(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cart'`,
  );
  if (!cartIndexes.some((index) => index.INDEX_NAME === "user_cart_combo_unique")) {
    await pool.query("ALTER TABLE `cart` ADD UNIQUE KEY user_cart_combo_unique (user_id, combo_id)");
  }
  const [cartComboForeignKeys] = await pool.execute(
    `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cart'
       AND COLUMN_NAME = 'combo_id' AND REFERENCED_TABLE_NAME = 'combos'`,
  );
  if (!cartComboForeignKeys.length) {
    await pool.query(
      `ALTER TABLE \`cart\` ADD CONSTRAINT user_cart_combo_fk
       FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE CASCADE`,
    );
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS coupons (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      code VARCHAR(64) NOT NULL UNIQUE,
      name VARCHAR(160) NOT NULL,
      description TEXT NULL,
      discount_type ENUM('percentage', 'fixed') NOT NULL,
      discount_value DECIMAL(12,2) NOT NULL,
      min_order_value DECIMAL(12,2) NOT NULL DEFAULT 0,
      start_date DATETIME NOT NULL,
      expiry_date DATETIME NOT NULL,
      usage_limit_global INT UNSIGNED NULL,
      usage_limit_per_customer INT UNSIGNED NOT NULL DEFAULT 1,
      usage_count INT UNSIGNED NOT NULL DEFAULT 0,
      status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
      coupon_scope ENUM(
        'all',
        'first_order_only',
        'new_customers_only',
        'specific_products',
        'specific_categories'
      ) NOT NULL DEFAULT 'all',
      applicable_product_ids JSON NOT NULL,
      applicable_category_ids JSON NOT NULL,
      applicable_subcategory_ids JSON NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY coupons_status_expiry_idx (status, expiry_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS offers (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(160) NOT NULL,
      offer_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
      description TEXT NULL,
      icon VARCHAR(32) NOT NULL DEFAULT 'Tag',
      status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
      show_in_header TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY offers_header_visibility_idx (status, show_in_header)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reviews (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      product_id BIGINT UNSIGNED NULL,
      combo_id BIGINT UNSIGNED NULL,
      user_name VARCHAR(191) NOT NULL,
      user_email VARCHAR(191) NULL,
      reviewer_user_id BIGINT UNSIGNED NULL,
      rating TINYINT UNSIGNED NOT NULL,
      comment TEXT NOT NULL,
      review_image VARCHAR(512) NULL,
      status ENUM('Pending', 'Published', 'Flagged') NOT NULL DEFAULT 'Pending',
      admin_reply TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY reviews_status_created_idx (status, created_at),
      KEY reviews_rating_idx (rating),
      UNIQUE KEY reviews_customer_product_unique (reviewer_user_id, product_id),
      UNIQUE KEY reviews_customer_combo_unique (reviewer_user_id, combo_id),
      CONSTRAINT reviews_reviewer_fk
        FOREIGN KEY (reviewer_user_id) REFERENCES users(id) ON DELETE SET NULL,
      CONSTRAINT reviews_product_fk
        FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
      CONSTRAINT reviews_combo_fk
        FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [comboReviewColumnRows] = await pool.execute(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reviews' AND COLUMN_NAME = 'combo_id'`,
  );
  if (!comboReviewColumnRows.length) {
    await pool.query("ALTER TABLE reviews ADD COLUMN combo_id BIGINT UNSIGNED NULL AFTER product_id");
  }
  const [comboReviewIndexRows] = await pool.execute(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reviews'
       AND INDEX_NAME = 'reviews_customer_combo_unique'`,
  );
  if (!comboReviewIndexRows.length) {
    await pool.query("CREATE UNIQUE INDEX reviews_customer_combo_unique ON reviews (reviewer_user_id, combo_id)");
  }
  const [comboReviewForeignKeys] = await pool.execute(
    `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reviews'
       AND COLUMN_NAME = 'combo_id' AND REFERENCED_TABLE_NAME = 'combos'`,
  );
  if (!comboReviewForeignKeys.length) {
    await pool.query(
      "ALTER TABLE reviews ADD CONSTRAINT reviews_combo_fk FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE SET NULL",
    );
  }
  const [reviewerColumnRows] = await pool.execute(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reviews' AND COLUMN_NAME = 'reviewer_user_id'`,
  );
  if (!reviewerColumnRows.length) {
    await pool.query("ALTER TABLE reviews ADD COLUMN reviewer_user_id BIGINT UNSIGNED NULL AFTER user_email");
  }
  const [reviewerIndexRows] = await pool.execute(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reviews'
       AND INDEX_NAME = 'reviews_customer_product_unique'`,
  );
  if (!reviewerIndexRows.length) {
    await pool.query("CREATE UNIQUE INDEX reviews_customer_product_unique ON reviews (reviewer_user_id, product_id)");
  }
  const [reviewerConstraintRows] = await pool.execute(
    `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'reviews'
       AND CONSTRAINT_NAME = 'reviews_reviewer_fk'`,
  );
  if (!reviewerConstraintRows.length) {
    await pool.query(
      "ALTER TABLE reviews ADD CONSTRAINT reviews_reviewer_fk FOREIGN KEY (reviewer_user_id) REFERENCES users(id) ON DELETE SET NULL",
    );
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS youtube_videos (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      video_code VARCHAR(32) NOT NULL UNIQUE,
      title VARCHAR(160) NOT NULL,
      video_source ENUM('link', 'upload') NOT NULL DEFAULT 'link',
      video_url VARCHAR(2048) NOT NULL,
      video_id CHAR(11) NULL,
      description TEXT NULL,
      thumbnail_image VARCHAR(512) NULL,
      thumbnail_url VARCHAR(2048) NULL,
      application_links JSON NOT NULL,
      documents JSON NOT NULL,
      follow_up_notes TEXT NULL,
      status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY youtube_videos_status_created_idx (status, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [youtubeVideoColumns] = await pool.execute(
    `SELECT COLUMN_NAME, IS_NULLABLE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'youtube_videos'`,
  );
  const youtubeVideoColumnMap = new Map(
    youtubeVideoColumns.map((column) => [column.COLUMN_NAME, column]),
  );
  if (!youtubeVideoColumnMap.has("video_source")) {
    await pool.query(
      "ALTER TABLE youtube_videos ADD COLUMN video_source ENUM('link', 'upload') NOT NULL DEFAULT 'link' AFTER title",
    );
  }
  if (youtubeVideoColumnMap.get("video_id")?.IS_NULLABLE === "NO") {
    await pool.query("ALTER TABLE youtube_videos MODIFY COLUMN video_id CHAR(11) NULL");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      order_id VARCHAR(32) NULL,
      user_id VARCHAR(255) NULL,
      customer_name VARCHAR(191) NOT NULL,
      customer_email VARCHAR(191) NULL,
      customer_phone VARCHAR(32) NOT NULL,
      order_type VARCHAR(32) NOT NULL DEFAULT 'Shop',
      fulfillment_type VARCHAR(16) NOT NULL DEFAULT 'Delivery',
      payment_method VARCHAR(32) NOT NULL,
      payment_status VARCHAR(32) NOT NULL DEFAULT 'Pending',
      status VARCHAR(32) NOT NULL DEFAULT 'Order Placed',
      subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
      discount_type VARCHAR(16) NOT NULL DEFAULT 'percentage',
      discount_value DECIMAL(12,2) NOT NULL DEFAULT 0,
      discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      coupon_code VARCHAR(64) NULL,
      gst_rate DECIMAL(5,2) NOT NULL DEFAULT 0,
      tax_mode VARCHAR(20) NOT NULL DEFAULT 'Tax Exclusive',
      gst_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      delivery_charge DECIMAL(12,2) NOT NULL DEFAULT 0,
      delivery_distance_km DECIMAL(8,2) NULL,
      express_delivery TINYINT(1) NOT NULL DEFAULT 0,
      total_amount DECIMAL(12,2) NOT NULL,
      tracking_number VARCHAR(191) NULL,
      courier_name VARCHAR(191) NULL,
      shipped_at DATETIME NULL,
      cancellation_reason TEXT NULL,
      cancelled_at DATETIME NULL,
      razorpay_order_id VARCHAR(64) NULL,
      razorpay_payment_id VARCHAR(64) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY orders_order_id_unique (order_id),
      UNIQUE KEY orders_razorpay_order_id_unique (razorpay_order_id),
      UNIQUE KEY orders_razorpay_payment_id_unique (razorpay_payment_id),
      KEY orders_status_created_idx (status, created_at),
      KEY orders_type_created_idx (order_type, created_at),
      KEY orders_customer_phone_idx (customer_phone),
      KEY orders_user_coupon_idx (user_id, coupon_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`address\` (
      order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
      user_id VARCHAR(255) NULL,
      customer_name VARCHAR(191) NOT NULL,
      customer_email VARCHAR(191) NULL,
      customer_phone VARCHAR(32) NOT NULL,
      address TEXT NULL,
      street_address VARCHAR(255) NOT NULL,
      city VARCHAR(191) NOT NULL,
      district VARCHAR(191) NULL,
      state VARCHAR(191) NOT NULL,
      country VARCHAR(191) NOT NULL DEFAULT 'India',
      zip_code VARCHAR(32) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY address_user_idx (user_id),
      CONSTRAINT address_order_fk
        FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [addressColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'address'`,
  );
  const addressColumnNames = new Set(addressColumns.map((column) => column.COLUMN_NAME));
  const addressColumnMigrations = [
    ["user_id", "ALTER TABLE `address` ADD COLUMN user_id VARCHAR(255) NULL AFTER order_id"],
    ["customer_name", "ALTER TABLE `address` ADD COLUMN customer_name VARCHAR(191) NULL AFTER user_id"],
    ["customer_email", "ALTER TABLE `address` ADD COLUMN customer_email VARCHAR(191) NULL AFTER customer_name"],
    ["customer_phone", "ALTER TABLE `address` ADD COLUMN customer_phone VARCHAR(32) NULL AFTER customer_email"],
  ];
  for (const [column, statement] of addressColumnMigrations) {
    if (!addressColumnNames.has(column)) {
      await pool.query(statement);
    }
  }
  const [addressIndexes] = await pool.execute(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'address'`,
  );
  if (!addressIndexes.some((index) => ["address_user_idx", "order_addresses_user_idx"].includes(index.INDEX_NAME))) {
    await pool.query("ALTER TABLE `address` ADD KEY address_user_idx (user_id)");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      order_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED NULL,
      combo_id BIGINT UNSIGNED NULL,
      combo_snapshot JSON NULL,
      product_name VARCHAR(191) NOT NULL,
      price DECIMAL(12,2) NOT NULL,
      quantity INT UNSIGNED NOT NULL,
      total DECIMAL(12,2) NOT NULL,
      variant_color VARCHAR(100) NOT NULL DEFAULT '',
      variant_size VARCHAR(100) NOT NULL DEFAULT '',
      image TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY order_items_order_idx (order_id, id),
      KEY order_items_product_idx (product_id),
      KEY order_items_combo_idx (combo_id),
      CONSTRAINT order_items_order_fk
        FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
      CONSTRAINT order_items_combo_fk
        FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [orderItemColumnRows] = await pool.execute(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items'`,
  );
  const orderItemColumns = new Set(orderItemColumnRows.map((column) => column.COLUMN_NAME));
  if (!orderItemColumns.has("combo_id")) {
    await pool.query("ALTER TABLE order_items ADD COLUMN combo_id BIGINT UNSIGNED NULL AFTER product_id");
  }
  if (!orderItemColumns.has("combo_snapshot")) {
    await pool.query("ALTER TABLE order_items ADD COLUMN combo_snapshot JSON NULL AFTER combo_id");
  }
  const [orderItemIndexes] = await pool.execute(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items'`,
  );
  if (!orderItemIndexes.some((index) => index.INDEX_NAME === "order_items_combo_idx")) {
    await pool.query("ALTER TABLE order_items ADD KEY order_items_combo_idx (combo_id)");
  }
  const [orderItemComboForeignKeys] = await pool.execute(
    `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items'
       AND COLUMN_NAME = 'combo_id' AND REFERENCED_TABLE_NAME = 'combos'`,
  );
  if (!orderItemComboForeignKeys.length) {
    await pool.query(
      `ALTER TABLE order_items ADD CONSTRAINT order_items_combo_fk
       FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE SET NULL`,
    );
  }
  await migrateLegacyOrderDetails(pool);
  await pool.query(
    `UPDATE \`address\` AS address
     INNER JOIN orders AS orders ON orders.id = address.order_id
     SET address.user_id = COALESCE(address.user_id, orders.user_id),
         address.customer_name = COALESCE(NULLIF(TRIM(address.customer_name), ''), orders.customer_name),
         address.customer_email = COALESCE(address.customer_email, orders.customer_email),
         address.customer_phone = COALESCE(NULLIF(TRIM(address.customer_phone), ''), orders.customer_phone)
     WHERE (address.user_id IS NULL AND orders.user_id IS NOT NULL)
        OR address.customer_name IS NULL OR TRIM(address.customer_name) = ''
        OR address.customer_phone IS NULL OR TRIM(address.customer_phone) = ''`,
  );
  const [missingAddressCustomers] = await pool.execute(
    `SELECT order_id FROM \`address\`
     WHERE customer_name IS NULL OR TRIM(customer_name) = ''
        OR customer_phone IS NULL OR TRIM(customer_phone) = ''
     LIMIT 1`,
  );
  if (missingAddressCustomers.length) {
    throw new Error(`Could not migrate customer details for order ${missingAddressCustomers[0].order_id}.`);
  }
  const [nullableCustomerColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'address'
       AND COLUMN_NAME IN ('customer_name', 'customer_phone') AND IS_NULLABLE = 'YES'`,
  );
  if (nullableCustomerColumns.length) {
    await pool.query(`
      ALTER TABLE \`address\`
      MODIFY COLUMN customer_name VARCHAR(191) NOT NULL,
      MODIFY COLUMN customer_phone VARCHAR(32) NOT NULL
    `);
  }
  const [orderColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'`,
  );
  const existingOrderColumns = new Set(orderColumns.map((column) => column.COLUMN_NAME));
  const orderMigrations = [
    ["order_id", "ALTER TABLE orders ADD COLUMN order_id VARCHAR(32) NULL"],
    ["fulfillment_type", "ALTER TABLE orders ADD COLUMN fulfillment_type VARCHAR(16) NOT NULL DEFAULT 'Delivery'"],
    ["subtotal", "ALTER TABLE orders ADD COLUMN subtotal DECIMAL(12,2) NOT NULL DEFAULT 0"],
    ["discount_type", "ALTER TABLE orders ADD COLUMN discount_type VARCHAR(16) NOT NULL DEFAULT 'percentage'"],
    ["discount_value", "ALTER TABLE orders ADD COLUMN discount_value DECIMAL(12,2) NOT NULL DEFAULT 0"],
    ["discount_amount", "ALTER TABLE orders ADD COLUMN discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0"],
    ["coupon_code", "ALTER TABLE orders ADD COLUMN coupon_code VARCHAR(64) NULL"],
    ["gst_rate", "ALTER TABLE orders ADD COLUMN gst_rate DECIMAL(5,2) NOT NULL DEFAULT 0"],
    ["tax_mode", "ALTER TABLE orders ADD COLUMN tax_mode VARCHAR(20) NOT NULL DEFAULT 'Tax Exclusive'"],
    ["gst_amount", "ALTER TABLE orders ADD COLUMN gst_amount DECIMAL(12,2) NOT NULL DEFAULT 0"],
    ["delivery_charge", "ALTER TABLE orders ADD COLUMN delivery_charge DECIMAL(12,2) NOT NULL DEFAULT 0"],
    ["delivery_distance_km", "ALTER TABLE orders ADD COLUMN delivery_distance_km DECIMAL(8,2) NULL"],
    ["express_delivery", "ALTER TABLE orders ADD COLUMN express_delivery TINYINT(1) NOT NULL DEFAULT 0"],
    ["razorpay_order_id", "ALTER TABLE orders ADD COLUMN razorpay_order_id VARCHAR(64) NULL"],
    ["razorpay_payment_id", "ALTER TABLE orders ADD COLUMN razorpay_payment_id VARCHAR(64) NULL"],
  ];
  for (const [column, statement] of orderMigrations) {
    if (!existingOrderColumns.has(column)) {
      await pool.query(statement);
    }
  }
  const [orderIndexes] = await pool.execute(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'`,
  );
  if (!orderIndexes.some((index) => index.INDEX_NAME === "orders_order_id_unique")) {
    await pool.query("ALTER TABLE orders ADD UNIQUE KEY orders_order_id_unique (order_id)");
  }
  if (!orderIndexes.some((index) => index.INDEX_NAME === "orders_user_coupon_idx")) {
    await pool.query("ALTER TABLE orders ADD KEY orders_user_coupon_idx (user_id, coupon_code)");
  }
  if (!orderIndexes.some((index) => index.INDEX_NAME === "orders_razorpay_order_id_unique")) {
    await pool.query("ALTER TABLE orders ADD UNIQUE KEY orders_razorpay_order_id_unique (razorpay_order_id)");
  }
  if (!orderIndexes.some((index) => index.INDEX_NAME === "orders_razorpay_payment_id_unique")) {
    await pool.query("ALTER TABLE orders ADD UNIQUE KEY orders_razorpay_payment_id_unique (razorpay_payment_id)");
  }
  await pool.query(
    `UPDATE orders
     SET order_id = CONCAT('ORD', LPAD(CAST(id AS CHAR), GREATEST(4, CHAR_LENGTH(CAST(id AS CHAR))), '0'))
     WHERE order_id IS NULL OR TRIM(order_id) = ''`,
  );
  await pool.query(
    `UPDATE orders
     SET subtotal = total_amount
     WHERE subtotal = 0 AND discount_amount = 0 AND gst_amount = 0 AND total_amount <> 0`,
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS product_stock (
      product_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
      available_stock INT NOT NULL DEFAULT 0,
      reserved_stock INT UNSIGNED NOT NULL DEFAULT 0,
      damaged_stock INT UNSIGNED NOT NULL DEFAULT 0,
      minimum_stock INT UNSIGNED NOT NULL DEFAULT 5,
      stock_type VARCHAR(32) NOT NULL DEFAULT 'Ready-Made Furniture',
      deduction_rule VARCHAR(16) NOT NULL DEFAULT 'deduct',
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT product_stock_product_fk FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      KEY product_stock_alert_idx (available_stock, minimum_stock)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await migrateProductStock(pool);
  await migrateFavoriteDetails(pool);
  await migratePrimaryImages(pool);
  for (const table of [
    "user_favorite_variant_images",
    "user_favorite_variants",
    "user_favorite_images",
    "user_favorite_customizations",
    "user_cart_variant_images",
    "user_cart_variants",
    "user_cart_images",
    "user_cart_customizations",
  ]) {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_settings (
      id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      allow_negative_stock TINYINT(1) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS store_tax_settings (
      id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      gst_enabled TINYINT(1) NOT NULL DEFAULT 1,
      gst_rate DECIMAL(5,2) NOT NULL DEFAULT 18.00,
      tax_mode VARCHAR(20) NOT NULL DEFAULT 'Tax Exclusive',
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS store_delivery_settings (
      id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      base_delivery_charge DECIMAL(12,2) NOT NULL DEFAULT 0,
      free_delivery_minimum DECIMAL(12,2) NOT NULL DEFAULT 0,
      per_km_charge DECIMAL(12,2) NOT NULL DEFAULT 0,
      max_delivery_distance DECIMAL(8,2) NOT NULL DEFAULT 15,
      delivery_area VARCHAR(32) NOT NULL DEFAULT 'Local',
      express_delivery TINYINT(1) NOT NULL DEFAULT 0,
      express_charge DECIMAL(12,2) NOT NULL DEFAULT 0,
      estimated_delivery VARCHAR(100) NOT NULL DEFAULT '3-7 business days',
      store_latitude DECIMAL(10,7) NULL,
      store_longitude DECIMAL(10,7) NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [storeTaxSettingColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_tax_settings'`,
  );
  if (!storeTaxSettingColumns.some((column) => column.COLUMN_NAME === "tax_mode")) {
    await pool.query(
      "ALTER TABLE store_tax_settings ADD COLUMN tax_mode VARCHAR(20) NOT NULL DEFAULT 'Tax Exclusive'",
    );
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS product_import_logs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      import_token CHAR(36) NOT NULL UNIQUE,
      created_by VARCHAR(191) NULL,
      file_name VARCHAR(255) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'preview',
      row_count INT UNSIGNED NOT NULL DEFAULT 0,
      valid_count INT UNSIGNED NOT NULL DEFAULT 0,
      errors JSON NULL,
      preview_data JSON NULL,
      confirmed_at TIMESTAMP NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY product_import_created_idx (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [importLogColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_import_logs'`,
  );
  if (!importLogColumns.some((column) => column.COLUMN_NAME === "preview_data")) {
    await pool.query("ALTER TABLE product_import_logs ADD COLUMN preview_data JSON NULL AFTER errors");
  }
  const [productsMissingCode] = await pool.execute(
    `SELECT id, created_at
     FROM products
     WHERE product_code IS NULL OR TRIM(product_code) = ''`,
  );
  for (const product of productsMissingCode) {
    const date = new Date(product.created_at);
    const year = Number.isNaN(date.getTime()) ? new Date().getFullYear() : date.getFullYear();
    const baseCode = `QF-${year}-${String(product.id).padStart(5, "0")}`;
    let productCode = baseCode;

    while (true) {
      const [matches] = await pool.execute(
        "SELECT id FROM products WHERE product_code = ? AND id <> ? LIMIT 1",
        [productCode, product.id],
      );
      if (!matches.length) break;
      productCode = `${baseCode}-${randomUUID().slice(0, 8).toUpperCase()}`;
    }

    await pool.execute(
      `UPDATE products
       SET product_code = ?, product_data = JSON_SET(product_data, '$.product_code', ?)
       WHERE id = ?`,
      [productCode, productCode, product.id],
    );
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_seed_history (
      seed_key VARCHAR(100) NOT NULL PRIMARY KEY,
      seeded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await migrateAppSeedHistory(pool);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dealers (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      dealer_code VARCHAR(32) NULL UNIQUE,
      name VARCHAR(191) NOT NULL,
      company_name VARCHAR(191) NOT NULL,
      contact_person VARCHAR(191) NULL,
      mobile VARCHAR(32) NOT NULL,
      whatsapp VARCHAR(32) NULL,
      email VARCHAR(191) NULL UNIQUE,
      gstin VARCHAR(15) NULL UNIQUE,
      pan VARCHAR(10) NULL UNIQUE,
      dealer_type VARCHAR(48) NOT NULL DEFAULT 'Retail Dealer',
      dealer_category VARCHAR(100) NULL,
      billing_address TEXT NULL,
      shipping_address TEXT NULL,
      city VARCHAR(100) NULL,
      district VARCHAR(100) NULL,
      state VARCHAR(100) NULL,
      pincode VARCHAR(12) NULL,
      opening_balance DECIMAL(14,2) NOT NULL DEFAULT 0,
      credit_limit DECIMAL(14,2) NOT NULL DEFAULT 0,
      payment_terms VARCHAR(100) NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'Active',
      notes TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dealers_mobile_unique (mobile),
      KEY dealers_status_created_idx (status, created_at),
      KEY dealers_name_idx (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS invoices (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      invoice_number VARCHAR(40) NULL UNIQUE,
      dealer_id BIGINT UNSIGNED NULL,
      invoice_date DATE NOT NULL,
      due_date DATE NULL,
      customer_name VARCHAR(191) NOT NULL,
      mobile VARCHAR(32) NULL,
      gstin VARCHAR(15) NULL,
      billing_address TEXT NULL,
      shipping_address TEXT NULL,
      sales_person VARCHAR(191) NULL,
      payment_terms VARCHAR(100) NULL,
      seller_state VARCHAR(100) NOT NULL,
      place_of_supply VARCHAR(100) NOT NULL,
      subtotal DECIMAL(14,2) NOT NULL DEFAULT 0,
      item_discount DECIMAL(14,2) NOT NULL DEFAULT 0,
      additional_discount DECIMAL(14,2) NOT NULL DEFAULT 0,
      taxable_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      cgst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      sgst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      igst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      delivery_charges DECIMAL(14,2) NOT NULL DEFAULT 0,
      installation_charges DECIMAL(14,2) NOT NULL DEFAULT 0,
      round_off DECIMAL(8,2) NOT NULL DEFAULT 0,
      grand_total DECIMAL(14,2) NOT NULL DEFAULT 0,
      previous_outstanding DECIMAL(14,2) NOT NULL DEFAULT 0,
      amount_paid DECIMAL(14,2) NOT NULL DEFAULT 0,
      credited_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      balance_due DECIMAL(14,2) NOT NULL DEFAULT 0,
      status VARCHAR(24) NOT NULL DEFAULT 'Unpaid',
      notes TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT invoices_dealer_fk FOREIGN KEY (dealer_id) REFERENCES dealers(id) ON DELETE RESTRICT,
      KEY invoices_dealer_date_idx (dealer_id, invoice_date),
      KEY invoices_status_date_idx (status, invoice_date),
      KEY invoices_date_idx (invoice_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS invoice_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      invoice_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED NULL,
      sku VARCHAR(128) NULL,
      product_name VARCHAR(191) NOT NULL,
      category VARCHAR(191) NULL,
      hsn_code VARCHAR(32) NULL,
      material VARCHAR(191) NULL,
      dimensions VARCHAR(191) NULL,
      quantity INT UNSIGNED NOT NULL,
      unit VARCHAR(32) NOT NULL DEFAULT 'pcs',
      unit_price DECIMAL(14,2) NOT NULL,
      discount_type VARCHAR(16) NOT NULL DEFAULT 'none',
      discount_value DECIMAL(14,2) NOT NULL DEFAULT 0,
      discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      gst_rate DECIMAL(5,2) NOT NULL DEFAULT 0,
      taxable_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      cgst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      sgst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      igst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      gst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      line_total DECIMAL(14,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT invoice_items_invoice_fk FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE,
      CONSTRAINT invoice_items_product_fk FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
      KEY invoice_items_product_idx (product_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [invoiceStockColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices'`,
  );
  const invoiceStockColumnNames = new Set(invoiceStockColumns.map((column) => column.COLUMN_NAME));
  if (!invoiceStockColumnNames.has("stock_deducted")) {
    await pool.query("ALTER TABLE invoices ADD COLUMN stock_deducted TINYINT(1) NOT NULL DEFAULT 0");
  }
  if (!invoiceStockColumnNames.has("cancel_reason")) {
    await pool.query("ALTER TABLE invoices ADD COLUMN cancel_reason TEXT NULL");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_transactions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      transaction_ref VARCHAR(191) NOT NULL UNIQUE,
      transaction_type VARCHAR(40) NOT NULL,
      reference_type VARCHAR(32) NULL,
      reference_id BIGINT UNSIGNED NULL,
      reference_number VARCHAR(100) NULL,
      created_by VARCHAR(191) NULL,
      remarks TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY stock_transactions_reference_idx (reference_type, reference_id),
      KEY stock_transactions_created_idx (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_movements (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      transaction_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED NULL,
      invoice_id BIGINT UNSIGNED NULL,
      invoice_item_id BIGINT UNSIGNED NULL,
      movement_key VARCHAR(191) NOT NULL UNIQUE,
      transaction_type VARCHAR(40) NOT NULL,
      product_name VARCHAR(191) NOT NULL,
      product_sku VARCHAR(128) NULL,
      previous_stock INT NOT NULL,
      stock_in INT UNSIGNED NOT NULL DEFAULT 0,
      stock_out INT UNSIGNED NOT NULL DEFAULT 0,
      damaged_in INT UNSIGNED NOT NULL DEFAULT 0,
      current_stock INT NOT NULL,
      updated_by VARCHAR(191) NULL,
      remarks TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT stock_movements_transaction_fk FOREIGN KEY (transaction_id) REFERENCES stock_transactions(id) ON DELETE RESTRICT,
      CONSTRAINT stock_movements_product_fk FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
      CONSTRAINT stock_movements_invoice_fk FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE SET NULL,
      CONSTRAINT stock_movements_invoice_item_fk FOREIGN KEY (invoice_item_id) REFERENCES invoice_items(id) ON DELETE SET NULL,
      KEY stock_movements_product_date_idx (product_id, created_at, id),
      KEY stock_movements_invoice_idx (invoice_id),
      KEY stock_movements_type_date_idx (transaction_type, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [stockMovementColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_movements'`,
  );
  if (!stockMovementColumns.some((column) => column.COLUMN_NAME === "damaged_in")) {
    await pool.query("ALTER TABLE stock_movements ADD COLUMN damaged_in INT UNSIGNED NOT NULL DEFAULT 0 AFTER stock_out");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_adjustments (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      transaction_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED NULL,
      quantity_change INT NOT NULL,
      reason VARCHAR(191) NOT NULL,
      created_by VARCHAR(191) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT stock_adjustments_transaction_fk FOREIGN KEY (transaction_id) REFERENCES stock_transactions(id) ON DELETE RESTRICT,
      CONSTRAINT stock_adjustments_product_fk FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
      KEY stock_adjustments_product_date_idx (product_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    INSERT IGNORE INTO product_stock
      (product_id, available_stock, minimum_stock, stock_type, deduction_rule)
    SELECT id, total_stock, 5,
           LEFT(COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(product_data, '$.inventory_type')), ''), 'Ready-Made Furniture'), 32),
           CASE
             WHEN LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(product_data, '$.stock_deduction_rule')), 'deduct')) IN ('none', 'made-to-order')
               OR LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(product_data, '$.inventory_type')), '')) LIKE '%made-to-order%' THEN 'none'
             ELSE 'deduct'
           END
    FROM products
  `);
  await pool.query("INSERT IGNORE INTO stock_settings (id, allow_negative_stock) VALUES (1, 0)");
  await pool.query("INSERT IGNORE INTO store_tax_settings (id, gst_enabled, gst_rate, tax_mode) VALUES (1, 1, 18.00, 'Tax Exclusive')");
  await pool.query("INSERT IGNORE INTO store_delivery_settings (id) VALUES (1)");
  await pool.query(`
    INSERT IGNORE INTO stock_transactions
      (transaction_ref, transaction_type, reference_type, reference_id, reference_number, remarks)
    SELECT CONCAT('opening-stock:', p.id), 'Opening Stock', 'product', p.id, p.product_code,
           'Existing product stock loaded into the stock ledger'
    FROM products p
    JOIN product_stock ps ON ps.product_id = p.id
    WHERE ps.available_stock > 0
  `);
  await pool.query(`
    INSERT IGNORE INTO stock_movements
      (transaction_id, product_id, movement_key, transaction_type, product_name, product_sku,
       previous_stock, stock_in, stock_out, current_stock, remarks)
    SELECT st.id, p.id, CONCAT('opening-stock:', p.id), 'Opening Stock', p.name, p.product_code,
           0, ps.available_stock, 0, ps.available_stock,
           'Existing product stock loaded into the stock ledger'
    FROM products p
    JOIN product_stock ps ON ps.product_id = p.id
    JOIN stock_transactions st ON st.transaction_ref = CONCAT('opening-stock:', p.id)
    WHERE ps.available_stock > 0
  `);
  const [productStockColumns] = await pool.execute(
    `SELECT COLUMN_TYPE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'total_stock'`,
  );
  if (productStockColumns[0]?.COLUMN_TYPE.includes("unsigned")) {
    await pool.query("ALTER TABLE products MODIFY COLUMN total_stock INT NOT NULL DEFAULT 0");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS invoice_payments (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      invoice_id BIGINT UNSIGNED NOT NULL,
      dealer_id BIGINT UNSIGNED NULL,
      paid_at DATE NOT NULL,
      payment_method VARCHAR(32) NOT NULL,
      transaction_id VARCHAR(100) NULL,
      reference_number VARCHAR(100) NULL,
      amount DECIMAL(14,2) NOT NULL,
      notes TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT invoice_payments_invoice_fk FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE,
      CONSTRAINT invoice_payments_dealer_fk FOREIGN KEY (dealer_id) REFERENCES dealers(id) ON DELETE SET NULL,
      KEY invoice_payments_date_idx (paid_at),
      KEY invoice_payments_dealer_idx (dealer_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credit_notes (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      credit_note_number VARCHAR(40) NULL UNIQUE,
      invoice_id BIGINT UNSIGNED NOT NULL,
      dealer_id BIGINT UNSIGNED NULL,
      credit_date DATE NOT NULL,
      reason VARCHAR(191) NOT NULL,
      amount DECIMAL(14,2) NOT NULL,
      notes TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT credit_notes_invoice_fk FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE RESTRICT,
      CONSTRAINT credit_notes_dealer_fk FOREIGN KEY (dealer_id) REFERENCES dealers(id) ON DELETE SET NULL,
      KEY credit_notes_invoice_date_idx (invoice_id, credit_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credit_note_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      credit_note_id BIGINT UNSIGNED NOT NULL,
      invoice_item_id BIGINT UNSIGNED NOT NULL,
      product_name VARCHAR(191) NOT NULL,
      hsn_code VARCHAR(32) NULL,
      quantity INT UNSIGNED NOT NULL,
      taxable_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      cgst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      sgst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      igst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      stock_disposition VARCHAR(16) NOT NULL DEFAULT 'pending',
      CONSTRAINT credit_note_items_note_fk FOREIGN KEY (credit_note_id) REFERENCES credit_notes(id) ON DELETE CASCADE,
      CONSTRAINT credit_note_items_invoice_item_fk FOREIGN KEY (invoice_item_id) REFERENCES invoice_items(id) ON DELETE RESTRICT,
      KEY credit_note_items_invoice_item_idx (invoice_item_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [creditItemColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_note_items'`,
  );
  if (!creditItemColumns.some((column) => column.COLUMN_NAME === "stock_disposition")) {
    await pool.query("ALTER TABLE credit_note_items ADD COLUMN stock_disposition VARCHAR(16) NOT NULL DEFAULT 'pending'");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dealer_ledger (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      dealer_id BIGINT UNSIGNED NOT NULL,
      invoice_id BIGINT UNSIGNED NULL,
      transaction_date DATE NOT NULL,
      transaction_type VARCHAR(40) NOT NULL,
      reference_number VARCHAR(100) NULL,
      description VARCHAR(500) NULL,
      debit DECIMAL(14,2) NOT NULL DEFAULT 0,
      credit DECIMAL(14,2) NOT NULL DEFAULT 0,
      balance DECIMAL(14,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT dealer_ledger_dealer_fk FOREIGN KEY (dealer_id) REFERENCES dealers(id) ON DELETE CASCADE,
      CONSTRAINT dealer_ledger_invoice_fk FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE SET NULL,
      KEY dealer_ledger_dealer_date_idx (dealer_id, transaction_date, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(191) NOT NULL,
      contact_person VARCHAR(191) NULL,
      phone VARCHAR(32) NOT NULL,
      email VARCHAR(191) NULL,
      gstin VARCHAR(15) NULL,
      address TEXT NULL,
      status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY suppliers_name_idx (name),
      KEY suppliers_status_idx (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_receipts (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      purchase_number VARCHAR(40) NULL UNIQUE,
      supplier_id BIGINT UNSIGNED NULL,
      supplier_bill_number VARCHAR(100) NULL,
      purchase_date DATE NOT NULL,
      is_opening_stock TINYINT(1) NOT NULL DEFAULT 0,
      subtotal DECIMAL(14,2) NOT NULL DEFAULT 0,
      discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      taxable_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      gst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      total_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      amount_paid DECIMAL(14,2) NOT NULL DEFAULT 0,
      balance_due DECIMAL(14,2) NOT NULL DEFAULT 0,
      payment_method VARCHAR(32) NULL,
      notes TEXT NULL,
      created_by VARCHAR(191) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT purchase_receipts_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
      KEY purchase_receipts_date_idx (purchase_date, id),
      KEY purchase_receipts_supplier_date_idx (supplier_id, purchase_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_receipt_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      purchase_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED NOT NULL,
      product_name VARCHAR(191) NOT NULL,
      sku VARCHAR(128) NULL,
      category VARCHAR(191) NULL,
      quantity INT UNSIGNED NOT NULL,
      unit_cost DECIMAL(14,2) NOT NULL,
      discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      taxable_amount DECIMAL(14,2) NOT NULL,
      gst_rate DECIMAL(5,2) NOT NULL DEFAULT 0,
      gst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      total_amount DECIMAL(14,2) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT purchase_receipt_items_purchase_fk FOREIGN KEY (purchase_id) REFERENCES purchase_receipts(id) ON DELETE CASCADE,
      CONSTRAINT purchase_receipt_items_product_fk FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
      KEY purchase_receipt_items_product_idx (product_id, purchase_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_receipt_payments (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      purchase_id BIGINT UNSIGNED NOT NULL,
      paid_at DATE NOT NULL,
      payment_method VARCHAR(32) NOT NULL,
      reference_number VARCHAR(100) NULL,
      amount DECIMAL(14,2) NOT NULL,
      notes TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT purchase_receipt_payments_purchase_fk FOREIGN KEY (purchase_id) REFERENCES purchase_receipts(id) ON DELETE CASCADE,
      KEY purchase_receipt_payments_date_idx (paid_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_returns (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      return_number VARCHAR(40) NULL UNIQUE,
      purchase_id BIGINT UNSIGNED NOT NULL,
      supplier_id BIGINT UNSIGNED NULL,
      return_date DATE NOT NULL,
      reason VARCHAR(191) NOT NULL,
      taxable_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      gst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      total_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      created_by VARCHAR(191) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT purchase_returns_purchase_fk FOREIGN KEY (purchase_id) REFERENCES purchase_receipts(id) ON DELETE RESTRICT,
      CONSTRAINT purchase_returns_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
      KEY purchase_returns_date_idx (return_date, id),
      KEY purchase_returns_purchase_idx (purchase_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_return_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      return_id BIGINT UNSIGNED NOT NULL,
      purchase_item_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED NOT NULL,
      product_name VARCHAR(191) NOT NULL,
      quantity INT UNSIGNED NOT NULL,
      taxable_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      gst_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      total_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      CONSTRAINT purchase_return_items_return_fk FOREIGN KEY (return_id) REFERENCES purchase_returns(id) ON DELETE CASCADE,
      CONSTRAINT purchase_return_items_purchase_item_fk FOREIGN KEY (purchase_item_id) REFERENCES purchase_receipt_items(id) ON DELETE RESTRICT,
      CONSTRAINT purchase_return_items_product_fk FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
      KEY purchase_return_items_purchase_item_idx (purchase_item_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expenses (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      expense_date DATE NOT NULL,
      category VARCHAR(100) NOT NULL,
      description VARCHAR(500) NOT NULL,
      amount DECIMAL(14,2) NOT NULL,
      payment_method VARCHAR(32) NOT NULL,
      reference_number VARCHAR(100) NULL,
      created_by VARCHAR(191) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY expenses_date_idx (expense_date, id),
      KEY expenses_category_date_idx (category, expense_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [invoiceColumns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices'`,
  );
  if (!invoiceColumns.some((column) => column.COLUMN_NAME === "credited_amount")) {
    await pool.query("ALTER TABLE invoices ADD COLUMN credited_amount DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER amount_paid");
  }

  const [columns] = await pool.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`,
  );
  const existingColumns = new Set(columns.map((column) => column.COLUMN_NAME));
  const migrations = [
    ["status", "ALTER TABLE users ADD COLUMN status ENUM('active', 'inactive') NOT NULL DEFAULT 'active'"],
    ["created_at", "ALTER TABLE users ADD COLUMN created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP"],
    ["updated_at", "ALTER TABLE users ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"],
    ["date_of_birth", "ALTER TABLE users ADD COLUMN date_of_birth DATE NULL"],
    ["profile_image", "ALTER TABLE users ADD COLUMN profile_image VARCHAR(255) NULL"],
    ["google_id", "ALTER TABLE users ADD COLUMN google_id VARCHAR(255) NULL"],
    ["auth_provider", "ALTER TABLE users ADD COLUMN auth_provider VARCHAR(32) NOT NULL DEFAULT 'password'"],
    ["deleted_at", "ALTER TABLE users ADD COLUMN deleted_at TIMESTAMP NULL"],
  ];

  for (const [column, statement] of migrations) {
    if (!existingColumns.has(column)) {
      await pool.query(statement);
    }
  }

  const [phoneColumns] = await pool.execute(
    `SELECT IS_NULLABLE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'phone'`,
  );
  if (phoneColumns[0]?.IS_NULLABLE === "NO") {
    await pool.query("ALTER TABLE users MODIFY COLUMN phone VARCHAR(32) NULL");
  }

  if (!existingColumns.has("id")) {
    await pool.query(`
      ALTER TABLE users
      DROP PRIMARY KEY,
      ADD COLUMN id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST
    `);
  }

  const [userIdColumns] = await pool.execute(
    `SELECT COLUMN_TYPE, EXTRA
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'user_id'`,
  );
  const userIdColumn = userIdColumns[0];

  if (userIdColumn.COLUMN_TYPE.toLowerCase() !== "varchar(255)" || userIdColumn.EXTRA.includes("auto_increment")) {
    await pool.query("ALTER TABLE users MODIFY COLUMN user_id VARCHAR(255) NOT NULL");
  }

  await pool.query(`
    UPDATE users
    SET user_id = UUID()
    WHERE user_id NOT REGEXP '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  `);

  const [indexes] = await pool.execute(
    `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`,
  );
  const userIdHasUniqueIndex = indexes.some(
    (index) => index.COLUMN_NAME === "user_id" && index.SEQ_IN_INDEX === 1 && index.NON_UNIQUE === 0,
  );

  if (!userIdHasUniqueIndex) {
    await pool.query("ALTER TABLE users ADD UNIQUE KEY users_user_id_unique (user_id)");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_addresses (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id VARCHAR(255) NOT NULL,
      label VARCHAR(40) NOT NULL DEFAULT 'Home',
      customer_name VARCHAR(120) NOT NULL,
      customer_phone VARCHAR(32) NOT NULL,
      street_address VARCHAR(255) NOT NULL,
      city VARCHAR(191) NOT NULL,
      district VARCHAR(191) NULL,
      state VARCHAR(191) NOT NULL,
      country VARCHAR(191) NOT NULL DEFAULT 'India',
      zip_code VARCHAR(32) NOT NULL,
      is_default TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY user_addresses_user_default_idx (user_id, is_default, id),
      CONSTRAINT user_addresses_user_fk
        FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  const [legacyAddresses] = await pool.execute(`
    SELECT a.user_id,
           LEFT(COALESCE(NULLIF(a.customer_name, ''), u.username), 120) AS customer_name,
           LEFT(COALESCE(NULLIF(a.customer_phone, ''), NULLIF(u.phone, '')), 32) AS customer_phone,
           a.street_address,
           a.city,
           a.district,
           a.state,
           COALESCE(a.country, 'India') AS country,
           a.zip_code,
           MAX(a.order_id) AS latest_order_id
    FROM \`address\` a
    INNER JOIN users u ON u.user_id = a.user_id
    WHERE a.user_id IS NOT NULL
      AND a.street_address IS NOT NULL AND TRIM(a.street_address) <> ''
      AND a.city IS NOT NULL AND TRIM(a.city) <> ''
      AND a.state IS NOT NULL AND TRIM(a.state) <> ''
      AND a.zip_code IS NOT NULL AND TRIM(a.zip_code) <> ''
      AND CHAR_LENGTH(TRIM(COALESCE(NULLIF(a.customer_phone, ''), NULLIF(u.phone, '')))) >= 6
      AND NOT EXISTS (
        SELECT 1 FROM user_addresses saved WHERE saved.user_id = a.user_id
      )
    GROUP BY a.user_id, a.customer_name, a.customer_phone, a.street_address, a.city,
             a.district, a.state, a.country, a.zip_code, u.username, u.phone
    ORDER BY a.user_id, latest_order_id DESC
  `);
  const legacyAddressesByUser = new Map();
  for (const address of legacyAddresses) {
    if (!legacyAddressesByUser.has(address.user_id)) legacyAddressesByUser.set(address.user_id, []);
    legacyAddressesByUser.get(address.user_id).push(address);
  }

  for (const [userId, addresses] of legacyAddressesByUser) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute("SELECT user_id FROM users WHERE user_id = ? FOR UPDATE", [userId]);
      const [savedAddresses] = await connection.execute(
        "SELECT id FROM user_addresses WHERE user_id = ? FOR UPDATE",
        [userId],
      );
      if (!savedAddresses.length) {
        for (const [index, address] of addresses.entries()) {
          await connection.execute(
            `INSERT INTO user_addresses
             (user_id, label, customer_name, customer_phone, street_address, city, district,
              state, country, zip_code, is_default)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              userId,
              index === 0 ? "Home" : `Address ${index + 1}`,
              address.customer_name,
              address.customer_phone,
              address.street_address,
              address.city,
              address.district,
              address.state,
              address.country,
              address.zip_code,
              index === 0 ? 1 : 0,
            ],
          );
        }
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

}

module.exports = { createPool, initializeDatabase };
