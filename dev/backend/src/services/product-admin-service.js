const { nextId, saveState } = require("../data/store");
const inventory = require("../repositories/inventory-repository");
const { GIFT_CATEGORY } = require("../domain/product-membership");

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const fail = (status, error) => ({ ok: false, status, error });
const allowed = (actor, permission) => (actor.role?.permissions || []).some(value => value === "*" || value === permission);
const editable = ["name", "category", "tag", "image", "description", "unit", "cashPrice", "cashPriceText", "regularPrice", "pointsPrice", "pointsPriceText", "supportsCash", "supportsPoints", "barcode", "locationCode", "backupLocation", "storageType", "pickSequence", "membershipGiftDays"];

function imageUrlValid(value) {
  if (!value || /[<>"'\\\s]/.test(value)) return false;
  if (/^\/(assets|uploads)\/[\w.%/-]+$/.test(value)) return !value.includes("..");
  try { return ["https:", "http:"].includes(new URL(value).protocol); } catch { return false; }
}

function prepareProduct(input, previous = {}) {
  const product = { name: "", category: "", tag: "", image: "", unit: "", description: "", barcode: "", locationCode: "", backupLocation: "", storageType: "ambient", pickSequence: 0, purchaseLimit: 0, cashPrice: 0, regularPrice: null, pointsPrice: 0, stock: 0, status: "off", supportsCash: true, supportsPoints: true, purePointsOnly: false, ...previous };
  if (own(input, "purchaseLimit")) {
    if (!Number.isSafeInteger(input.purchaseLimit) || input.purchaseLimit < 0 || input.purchaseLimit > 100000000) return fail(400, "限购数量须为 0 至 100000000 的整数，0 表示不限购");
    product.purchaseLimit = input.purchaseLimit;
  }
  for (const [key, limit] of Object.entries({ name: 120, category: 40, tag: 80, image: 2000, description: 5000, unit: 40 })) {
    if (!own(input, key)) continue;
    if (typeof input[key] !== "string" || input[key].trim().length > limit) return fail(400, `${key} 字段格式或长度不正确`);
    product[key] = input[key].trim();
    if (key !== "description" && /[<>]/.test(product[key])) return fail(400, "商品资料不支持 HTML 标签");
  }
  for (const [key, limit] of Object.entries({ barcode: 80, locationCode: 40, backupLocation: 40 })) {
    if (!own(input, key)) continue;
    if (typeof input[key] !== "string" || input[key].trim().length > limit || /[<>]/.test(input[key])) return fail(400, `${key} 字段格式或长度不正确`);
    product[key] = input[key].trim();
  }
  if (own(input, "storageType")) {
    if (!["ambient", "chilled", "frozen", "fresh"].includes(input.storageType)) return fail(400, "储存类型无效");
    product.storageType = input.storageType;
  }
  if (own(input, "pickSequence")) {
    if (!Number.isSafeInteger(input.pickSequence) || input.pickSequence < 0 || input.pickSequence > 100000) return fail(400, "拣货顺序必须是非负整数");
    product.pickSequence = input.pickSequence;
  }
  for (const key of ["supportsCash", "supportsPoints", "purePointsOnly"]) {
    if (!own(input, key)) continue;
    if (typeof input[key] !== "boolean") return fail(400, "销售方式必须为有效选项");
    product[key] = input[key];
  }
  if (previous.id && product.purePointsOnly !== previous.purePointsOnly) return fail(400, "已建商品不能切换销售类型，请新建商品");
  if (own(input, "status")) {
    if (!["on", "off"].includes(input.status)) return fail(400, "上下架状态无效");
    product.status = input.status;
  }
  if (own(input, "regularPrice") && !product.purePointsOnly) {
    const value = input.regularPrice;
    if (typeof value === "string") {
      if (value.trim().length > 120) return fail(400, "零售价展示文字最多 120 个字符");
      product.regularPrice = value.trim();
    } else if (value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100000000 && Math.abs(value * 100 - Math.round(value * 100)) <= 0.000001)) {
      product.regularPrice = value;
    } else return fail(400, "零售价须为展示文字或有效金额");
  }
  for (const key of ["pointsPriceText", "cashPriceText"]) {
    if (!own(input, key)) continue;
    if (typeof input[key] !== "string" || input[key].trim().length > 120 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(input[key])) return fail(400, "价格展示文字须为最多 120 个字符的文本，不能包含控制字符");
    product[key] = input[key].trim();
  }
  for (const key of ["stock", "pointsPrice", "cashPrice"]) {
    if (!own(input, key)) continue;
    const money = key === "cashPrice";
    if (money && product.purePointsOnly) continue;
    const value = input[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100000000
      || (!money && !Number.isSafeInteger(value)) || (money && Math.abs(value * 100 - Math.round(value * 100)) > 0.000001)) {
      return fail(400, money ? "会员价须为非负金额，最多两位小数" : "库存和积分价须为非负整数");
    }
    product[key] = value;
  }
  if (!product.name) return fail(400, "请填写商品名称");
  if (own(input, "membershipGiftDays") && (!Number.isInteger(input.membershipGiftDays) || input.membershipGiftDays < 0 || input.membershipGiftDays > 365)) return fail(400, "每件赠送会员天数须为 0 至 365 的整数");
  product.membershipGiftDays = input.membershipGiftDays ?? (product.category === GIFT_CATEGORY && previous.category !== GIFT_CATEGORY ? 30 : previous.membershipGiftDays ?? 0);
  if (product.category === GIFT_CATEGORY) {
    if (product.purePointsOnly || !product.supportsCash || product.membershipGiftDays < 1) return fail(400, "买商品送会员专区须为现金实物商品，每件赠送 1 至 365 天会员");
    product.supportsPoints = false;
  } else if (product.membershipGiftDays > 0) return fail(400, "赠送会员的商品请归入买商品送会员专区");
  if (product.image && !imageUrlValid(product.image)) return fail(400, "请使用有效商品图片地址或上传图片");
  if (product.purePointsOnly) Object.assign(product, { cashPrice: null, regularPrice: null, supportsCash: false, supportsPoints: true });
  if (product.status === "on") {
    const missing = [];
    if (!product.category) missing.push("商品分类");
    if (!product.image) missing.push("商品主图");
    if (product.stock <= 0) missing.push("可售库存（大于 0）");
    if (!product.purePointsOnly && (!product.supportsCash || !(product.cashPrice > 0))) missing.push("会员价（大于 0）");
    if (!product.purePointsOnly && !(typeof product.regularPrice === "string" ? product.regularPrice.trim() : product.regularPrice > 0)) missing.push("零售价展示文字");
    if (product.supportsPoints && !(product.pointsPrice > 0)) missing.push("积分价（大于 0）");
    if (missing.length) return fail(400, `暂不能上架，请完善：${missing.join("、")}`);
  }
  return { ok: true, product };
}

function createProduct(state, input, actor, logOperation) {
  if (!allowed(actor, "product:write")) return fail(403, "缺少商品管理权限");
  if ((state.config?.deletedProductCategories || []).includes(String(input.category || "").trim())) return fail(400, "该分类已删除，请选择其他分类");
  const result = prepareProduct(input);
  if (!result.ok) return result;
  const product = result.product;
  if (product.purePointsOnly && !allowed(actor, "points_product:write")) return fail(403, "缺少纯积分商品管理权限");
  if (product.stock > 0 && !allowed(actor, "stock:write")) return fail(403, "缺少库存管理权限");
  if (!String(input.reason || "").trim()) return fail(400, "请填写操作原因");
  Object.assign(product, { id: nextId("p"), revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const visible = require("../repositories/product-repository").listVisible(state);
  product.sortOrder = visible.length ? (visible[0].sortOrder ?? 0) - 1 : 0;
  if (product.status === "on") product.publishedAt = product.updatedAt;
  state.products.unshift(product);
  inventory.addEntry(state, { product, changeType: "initial_stock", quantityDelta: product.stock, stockBefore: 0, stockAfter: product.stock, batchNo: input.batchNo, reason: input.reason, actor });
  logOperation(state, actor, "product.create", "product", product.id, { after: structuredClone(product), reason: input.reason });
  saveState();
  return { ok: true, product };
}

function updateProduct(state, productId, input, actor, logOperation) {
  const product = state.products.find(item => item.id === productId);
  if (!product || product.deletedAt) return fail(404, "商品不存在或已删除");
  if (own(input, "category") && (state.config?.deletedProductCategories || []).includes(String(input.category || "").trim())) return fail(400, "该分类已删除，请选择其他分类");
  const changes = [...editable, "status", "purePointsOnly", "purchaseLimit"].filter(key => own(input, key));
  const limitOnly = changes.length === 1 && changes[0] === "purchaseLimit" && !own(input, "stock");
  const stockChange = own(input, "stock");
  if (!changes.length && !stockChange) return fail(400, "没有可保存的商品变更");
  if (changes.length && !allowed(actor, "product:write")) return fail(403, "缺少商品管理权限");
  if (product.purePointsOnly && changes.length && !allowed(actor, "points_product:write")) return fail(403, "缺少纯积分商品管理权限");
  if (stockChange && !allowed(actor, "stock:write")) return fail(403, "缺少库存管理权限");
  if (!String(input.reason || "").trim()) return fail(400, "请填写操作原因");
  if (own(input, "purchaseLimit") && !own(input, "expectedRevision")) return fail(409, "请刷新商品后重新设置限购");
  if (own(input, "expectedRevision") && input.expectedRevision !== (product.revision || 0)) return fail(409, "商品资料已更新，请刷新后重新编辑");
  if (stockChange && input.expectedStock !== product.stock) return fail(409, "库存已变化，请刷新后重新核对库存");
  if (product.status === "on" && editable.some(key => own(input, key) && input[key] !== product[key])) return fail(409, "请先下架商品，再修改商品资料或售价");
  // Stock/quota adjustments do not republish goods, including sold-out goods.
  const skipPublication = (stockChange && !changes.length) || limitOnly;
  const validationInput = skipPublication ? { ...input, status: "off" } : input;
  const result = prepareProduct(validationInput, product);
  if (!result.ok) return result;
  const next = result.product;
  if (skipPublication) next.status = product.status;
  const before = structuredClone(product);
  next.revision = (product.revision || 0) + 1;
  next.updatedAt = new Date().toISOString();
  if (next.status === "on" && product.status !== "on") next.publishedAt = next.updatedAt;
  Object.assign(product, next);
  if (product.stock !== before.stock) inventory.addEntry(state, { product, changeType: inventory.inferAdminChangeType(before.stock, product.stock, input.inventoryChangeType), quantityDelta: product.stock - before.stock, stockBefore: before.stock, stockAfter: product.stock, batchNo: input.batchNo, reason: input.reason, actor });
  logOperation(state, actor, limitOnly ? "product.purchase_limit" : input.status && input.status !== before.status ? `product.${input.status === "on" ? "publish" : "unpublish"}` : "product.update", "product", product.id, { before, after: structuredClone(product), reason: input.reason });
  saveState();
  return { ok: true, product };
}

module.exports = { createProduct, updateProduct, imageUrlValid, prepareProduct };
