// Normalización de teléfonos para cruzar al cliente de la web con los
// compradores que carga el backoffice (auction_buyers.phoneNormalized).
// Es la misma regla que helpers/phone.js del backoffice (ver
// docs/compradores-post-remate.md allá): si se cambia acá, cambiarla allá.
//
//   "099 123 456", "+598 99123456", "099123456"  ->  "99123456"
//   "+55 11 91234-5678"                          ->  "5511912345678"

function normalizePhone(value) {
    let digits = String(value == null ? "" : value).replace(/[^0-9]/g, "");
    if (digits.length === 11 && digits.indexOf("598") === 0) {
        digits = digits.slice(3);
    }
    return digits.replace(/^0+/, "");
}

// Teléfono normalizado de un cliente de la web, a partir de
// customers_complete.phoneCountryCode ("+598") y phoneNumber.
function customerPhone(phoneCountryCode, phoneNumber) {
    if (!phoneNumber) return "";
    return normalizePhone(String(phoneCountryCode || "") + String(phoneNumber));
}

module.exports = { normalizePhone, customerPhone };
