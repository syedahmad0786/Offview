// Which form fields are payment card fields, and which values are card numbers (shared/sanitize.js). The browser side
// is tests/e2e/card-fields.mjs. All numbers are the public test numbers of the card networks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/sanitize.js';

const { cardKind, cardValue } = globalThis.ABX.sanitize;
const kinds = (list, read) => list.map((x) => [x, cardKind(read(x))]);
const all = (list, read, want) => assert.deepEqual(kinds(list, read).filter(([, k]) => !want.includes(k)), []);
const byName = (name) => ({ type: 'text', name }), byLabel = (label) => ({ type: 'text', label }), byHint = (placeholder) => ({ type: 'text', placeholder });

test('autocomplete decides, whatever else the field says', () => {
  for (const [ac, want] of [['cc-number', 'number'], ['section-a billing cc-csc', 'code'], ['cc-cvv', 'code'], ['cc-exp', 'expiry'], ['cc-exp-month', 'expiry'], ['CC-EXP-YEAR', 'expiry']]) {
    assert.equal(cardKind({ type: 'text', autocomplete: ac, label: 'Phone' }), want, ac);
  }
  for (const ac of ['tel', 'shipping postal-code', 'one-time-code', 'cc-name', 'cc-type', 'bday', 'email']) {
    assert.equal(cardKind({ type: 'text', autocomplete: ac, name: 'cardNumber' }), 'other', ac);
  }
  assert.equal(cardKind({ type: 'text', autocomplete: 'off', name: 'cardNumber' }), 'number');
});

test('card numbers by name, id, label and placeholder', () => {
  all(['cardNumber', 'card_number', 'card-number', 'cardnumber', 'ccnumber', 'cc-num', 'ccNo', 'creditCardNumber', 'credit_card_no', 'payment[card_number]', 'debitCardNumber', 'x_card_num', 'billing.cardNumber'], byName, ['number']);
  all(['Card number', 'Credit card number*', 'Debit card no.', 'Your card number', 'Kartennummer', 'Kreditkartennummer', 'Karten-Nr.', 'Numéro de carte', 'Numéro de la carte bancaire', 'N° de carte',
    'Número de tarjeta', 'Número de la tarjeta', 'Numero della carta', 'Numero carta di credito', 'Número do cartão', 'Kaartnummer', 'Creditcardnummer', 'Kart numarası', 'Numer karty', 'Номер карты', 'Номер банковской карты',
    '卡号', '信用卡卡号', 'カード番号', '카드 번호', 'رقم البطاقة', 'कार्ड नंबर', 'کارڈ نمبر'], byLabel, ['number']);
  all(['Card number', 'Numéro de carte'], byHint, ['number']);
});

test('security codes and expiry dates; the ambiguous ones wait for a card number in the form', () => {
  all(['cvv', 'cvc', 'cvv2', 'cardCvc', 'card_cvv', 'cc-csc', 'securityCodeCvv', 'cardSecurityCode'], byName, ['code']);
  all(['CVV', 'CVC/CVV', 'CVV code', 'Card security code', 'Card verification number', 'Kartenprüfnummer', 'Prüfnummer', 'Cryptogramme visuel'], byLabel, ['code']);
  all(['Security code', 'Sicherheitscode', 'Code de sécurité', 'Código de seguridad', 'Codice di sicurezza', 'Código de segurança', 'Beveiligingscode', 'Güvenlik kodu', 'Код безопасности', '安全码', 'セキュリティコード', 'رمز الأمان'], byLabel, ['code?']);
  all(['cardExpiry', 'cc-exp', 'ccExpMonth', 'card_exp_year', 'cardExpirationDate'], byName, ['expiry']);
  all(['expiry', 'expMonth', 'exp_year', 'expirationDate'], byName, ['expiry?']);
  all(['Expiry date', 'Expiration', 'Valid thru', 'Gültig bis', 'Ablaufdatum', "Date d'expiration", 'Fecha de caducidad', 'Vencimiento', 'Scadenza', 'Validade', 'Vervaldatum', 'Son kullanma tarihi', 'Data ważności', 'Срок действия', '有效期', '有効期限', 'تاريخ الانتهاء'], byLabel, ['expiry?']);
  all(['MM/YY', 'MM / YY', 'MM/AA', 'MM/JJ'], byHint, ['expiry?']);
});

test('order numbers, phones, postcodes and cards that pay nothing stay ordinary fields', () => {
  const ordinary = ['', 'other'];
  all(['orderNumber', 'order_no', 'phone', 'phoneNumber', 'zip', 'postcode', 'accountNumber', 'customerId', 'invoiceNumber', 'trackingNumber', 'discard_number', 'scorecardNumber', 'cardinality', 'wildcard', 'companyNumber', 'number',
    'giftCardNumber', 'loyalty_card_number', 'membershipCardNumber', 'idCardNumber', 'libraryCard', 'simCardNumber', 'cardTitle', 'cardholderName', 'nameOnCard', 'expertise', 'export', 'experience', 'accept'], byName, ordinary);
  all(['Order number', 'Phone number', 'Postcode', 'Gift card number', 'Business card name', 'Name on card', 'Bestellnummer', 'Telefonnummer', 'Postleitzahl', 'Personalausweis Kartennummer', 'Kundenkarte Nummer', 'Numéro de commande', 'Code postal',
    'Numéro de carte de fidélité', "Numéro de carte d'identité", 'Número de pedido', 'Código postal', 'Teléfono', 'Tarjeta de identidad número', 'Numero ordine', 'CAP', 'Número do pedido', 'CEP', 'Bestelnummer', 'Sipariş numarası',
    'Номер заказа', 'Телефон', '订单号', '身份证号', '注文番号', '電話番号', 'رقم الطلب', 'رقم الهاتف', 'ऑर्डर नंबर', 'فون نمبر', 'Coupon', 'Message', 'Search'], byLabel, ordinary);
});

test('a label that says gift or loyalty card wins over a name like card_number', () => {
  assert.equal(cardKind({ type: 'text', name: 'card_number', label: 'Gift card number' }), 'other');
  assert.equal(cardKind({ type: 'text', id: 'cardNumber', label: 'Numéro de carte de fidélité' }), 'other');
  assert.equal(cardKind({ type: 'text', name: 'card_number', label: 'Gift card number', autocomplete: 'cc-number' }), 'number');
});

test('a verification code is a card code only in a field for three or four digits', () => {
  for (const label of ['Verification code', 'Code de vérification', 'Código de verificación', 'رمز التحقق']) {
    assert.equal(cardKind({ type: 'text', label }), '', label);
    assert.equal(cardKind({ type: 'text', label, maxlength: '6' }), '', label);
    assert.equal(cardKind({ type: 'text', label, maxlength: '4' }), 'code?', label);
  }
});

test('text that only stands near a field never overrules its own name', () => {
  assert.equal(cardKind({ type: 'text', name: 'card_number', near: 'Have a gift card?' }), 'number');
  assert.equal(cardKind({ type: 'text', name: 'card_number', id: 'store_id_3' }), 'number');
  assert.equal(cardKind({ type: 'text', name: 'card_number', near: 'Gift card number' }), 'number');
  assert.equal(cardKind({ type: 'text', name: 'q1', near: 'Card number' }), 'number');
  assert.equal(cardKind({ type: 'text', name: 'q1', near: 'Gift card number' }), 'other');
  assert.equal(cardKind({ type: 'text', name: 'q1', near: 'Have a gift card?' }), '');
});

test('a complete, valid card number is one in any grouping', () => {
  for (const v of ['4242424242424242', '4242 4242 4242 4242', '5555-5555-5555-4444', '378282246310005', '3782 822463 10005', '6011111111111117', '3530111333300000', '30569309025904', '2223003122003222', '6200000000000005', ' 4000056655665556 ']) assert.equal(cardValue(v), 'card', v);
  for (const v of ['4242424242424241', '4242424', '424242424242', '5555 5555 5555', '490154203237518']) assert.equal(cardValue(v), 'partial', v);
});

test('other numbers are not card numbers', () => {
  for (const v of ['', '424242', '4000', '10115', '90210-1234', '+1 415 555 0100', '(415) 555-0100', '0300 1234567', '07700 900123', '1234567890123456', '9400110200881234567890', '9781402894626', '1111111111111111',
    'GB82 WEST 1234 5698 7654 32', '4242 4242 4242 4242 please', 'INV-4242424242424242', '2026-12-23', '192.168.10.12', '12:30', '100245678901']) assert.equal(cardValue(v), '', v);
});
