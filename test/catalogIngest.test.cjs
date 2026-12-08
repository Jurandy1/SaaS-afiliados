"use strict";

const assert = require("assert");
const { parseOfferText, normalizeExtractors, offerQualityScore } = require("../server/catalogIngest");

const automatic = parseOfferText([
  "🔥 Headset Gamer Bluetooth Pro",
  "De R$ 299,90 por apenas R$ 199,90 no PIX",
  "Cupom: GANHE10",
  "Frete grátis para todo Brasil",
  "https://shopee.com.br/headset-i.123.456",
].join("\n"));
assert.equal(automatic.title, "Headset Gamer Bluetooth Pro");
assert.equal(automatic.price, 199.9);
assert.equal(automatic.oldPrice, 299.9);
assert.equal(automatic.coupon, "GANHE10");
assert.equal(automatic.freeShipping, true);
assert.equal(automatic.paymentOption, "no PIX");
assert.equal(automatic.urls.length, 1);

const manual = parseOfferText([
  "OFERTA IMPERDÍVEL!",
  "[t] Teclado Mecânico RGB",
  "[p] 149,50",
  "[d] 249,90",
  "[c] TECLADO20",
  "[f] sim",
  "[pg] em 10x sem juros",
  "https://amazon.com.br/dp/B012345678",
].join("\n"));
assert.equal(manual.title, "Teclado Mecânico RGB");
assert.equal(manual.price, 149.5);
assert.equal(manual.oldPrice, 249.9);
assert.equal(manual.coupon, "TECLADO20");
assert.equal(manual.freeShipping, true);
assert.equal(manual.paymentOption, "em 10x sem juros");

const limited = parseOfferText("Produto exemplo\nR$ 99,90\nCupom: TESTE10\nFrete grátis", {
  title: true, price: true, coupon: false, freeShipping: false, oldPrice: false, paymentOption: false,
});
assert.equal(limited.title, "Produto exemplo");
assert.equal(limited.price, 99.9);
assert.equal(limited.coupon, "");
assert.equal(limited.freeShipping, false);
assert.deepEqual(normalizeExtractors({ coupon: false }).coupon, false);

const strong = offerQualityScore({ price: 100, oldPrice: 200, coupon: "OFERTA10", freeShipping: true, imageUrl: "https://img" });
const weak = offerQualityScore({ price: 100, oldPrice: 0 });
assert(strong > weak, "oferta com desconto, cupom e frete deve ter prioridade");
assert.equal(strong, 72);
assert.equal(weak, 2);

console.log("Raspador: extração automática, tags manuais e campos configuráveis validados.");
