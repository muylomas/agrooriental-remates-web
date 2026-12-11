// Compras en remates: los datos de facturación y envío que el comprador
// completa en /usuario/compras. Las filas las crea el backoffice
// (auction_buyers, auction_sales, auction_buyer_messages); acá solo se leen y
// se actualizan. Ver docs/compradores-post-remate.md en el backoffice.

const connection = require('../connection_db');
const common_auth = require('../auth/common');
const phone = require('../../helpers/phone');

// Datos que se piden por lote, en el orden del mensaje de WhatsApp. max es el
// largo de la columna en auction_sales.
const FIELDS = [
    { key: "dicosePropiedad", label: "DICOSE Propiedad", urgent: true, max: 200 },
    { key: "razonSocialPropiedad", label: "Razón Social", urgent: true, max: 200 },
    { key: "rutCi", label: "RUT / CI", urgent: true, max: 20 },
    { key: "direccion", label: "Dirección", urgent: true, max: 300 },
    { key: "dicoseFisico", label: "DICOSE Físico", urgent: true, max: 200 },
    { key: "razonSocialFisico", label: "Razón Social (físico)", urgent: true, max: 200 },
    { key: "paraje", label: "Paraje", urgent: true, max: 200 },
    { key: "formaPago", label: "Forma de pago", urgent: true, max: 50 },
    { key: "email", label: "Mail", urgent: false, max: 200 },
    { key: "codigoCriador", label: "Código Criador", urgent: false, max: 200 },
];
const FIELD_KEYS = FIELDS.map(function (f) { return f.key; });
const URGENT_FIELDS = FIELDS.filter(function (f) { return f.urgent; });
const LATER_FIELDS = FIELDS.filter(function (f) { return !f.urgent; });

// "Pendiente" y "A confirmar" no completan el dato (siguen los recordatorios):
// "A confirmar" es para el cliente que todavía no decidió. Misma lista que el
// backoffice (routes/auctions/buyers/common.js).
const PAYMENT_METHODS = ["Contado - Transf", "Tarjeta - 18 cuotas", "12 Cuotas", "A confirmar", "Pendiente"];
const PAYMENT_INCOMPLETE = ["Pendiente", "A confirmar"];

// Respuestas al código de criador que completan el dato.
const BREEDER_CODE_OPTIONS = ["Ninguno", "No sabe"];

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function query(conn, sql, params) {
    return new Promise(function (resolve, reject) {
        conn.query(sql, params, function (err, results) {
            if (err) reject(err);
            else resolve(results);
        });
    });
}

function db(sql, params) {
    return query(connection, sql, params);
}

function getConnection() {
    return new Promise(function (resolve, reject) {
        connection.getConnection(function (err, conn) {
            if (err) reject(err);
            else resolve(conn);
        });
    });
}

// Corre fn(conn) dentro de una transacción.
async function transaction(fn) {
    const conn = await getConnection();
    try {
        await query(conn, "START TRANSACTION", []);
        const result = await fn(conn);
        await query(conn, "COMMIT", []);
        return result;
    }
    catch (e) {
        try { await query(conn, "ROLLBACK", []); } catch (e2) { }
        throw e;
    }
    finally {
        conn.release();
    }
}

function isFieldComplete(key, value) {
    const text = String(value == null ? "" : value).trim();
    if (!text) return false;
    if (key === "formaPago" && PAYMENT_INCOMPLETE.indexOf(text) !== -1) return false;
    return true;
}

function parseSources(value) {
    if (!value) return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    }
    catch (e) {
        return {};
    }
}

function missingFields(sale, fields) {
    return fields.filter(function (f) { return !isFieldComplete(f.key, sale[f.key]); });
}

function joinWithY(items) {
    if (items.length <= 1) return items.join("");
    return items.slice(0, -1).join(", ") + " y " + items[items.length - 1];
}

// "lote 3" / "lotes 3 y 7"
function lotsText(labels) {
    return (labels.length == 1 ? "lote " : "lotes ") + joinWithY(labels);
}

// Cliente con la sesión iniciada: { id, phone } o null. phone es el
// teléfono normalizado (helpers/phone.js).
async function sessionCustomer(sessionID) {
    const rows = await db(
        `
            SELECT
                customers.id AS id,
                customers.phoneCountry AS phoneCountry,
                customers.phoneNumber AS phoneNumber,
                customers_complete.phoneCountryCode AS phoneCountryCode
            FROM customers
            LEFT JOIN customers_complete ON customers_complete.customerId = customers.id
            WHERE customers.session = ?
            LIMIT 1
        `,
        [sessionID]
    );
    if (!rows.length || !rows[0].id) return null;
    const row = rows[0];
    const countryCode = row.phoneCountryCode || common_auth.phoneCountryCode(row.phoneCountry);
    return {
        id: row.id,
        phone: phone.customerPhone(countryCode, row.phoneNumber),
        phoneDisplay: row.phoneNumber ? (countryCode + " " + row.phoneNumber).trim() : "",
    };
}

// Condición SQL de "compras de este cliente": por cuenta o por teléfono.
function ownerWhere(customer) {
    if (customer.phone) {
        return {
            sql: "(auction_buyers.customerId = ? OR auction_buyers.phoneNormalized = ?)",
            params: [customer.id, customer.phone],
        };
    }
    return { sql: "auction_buyers.customerId = ?", params: [customer.id] };
}

// Ata a la cuenta las compras que coinciden por teléfono y todavía no tienen
// cliente (el backoffice las crea con el teléfono que llegó al mostrador).
async function linkByPhone(customer) {
    if (!customer.phone) return;
    await db(
        `
            UPDATE auction_buyers SET
                customerId = ?
            WHERE
                customerId IS NULL AND
                phoneNormalized = ?
        `,
        [customer.id, customer.phone]
    );
}

// Compradores (auction_buyers) del cliente, opcionalmente de un remate.
async function getBuyers(customer, auctionId) {
    const where = ownerWhere(customer);
    let sql = `
        SELECT
            auction_buyers.id AS id,
            auction_buyers.auctionId AS auctionId,
            auction_buyers.status AS status,
            auctions.name AS auctionName
        FROM auction_buyers
        LEFT JOIN auctions ON auctions.id = auction_buyers.auctionId
        WHERE ${where.sql}
    `;
    const params = where.params.slice();
    if (auctionId) {
        sql += " AND auction_buyers.auctionId = ?";
        params.push(auctionId);
    }
    sql += " ORDER BY auction_buyers.auctionId DESC, auction_buyers.id ASC";
    return db(sql, params);
}

// Lotes vendidos a esos compradores, con el número visible del lote (lotLabel
// o subId), el nombre y el RP del caballo.
async function getSales(conn, buyerIds) {
    if (!buyerIds.length) return [];
    return query(
        conn || connection,
        `
            SELECT
                auction_sales.id AS id,
                auction_sales.auctionBuyerId AS auctionBuyerId,
                auction_sales.auctionId AS auctionId,
                auction_sales.lotId AS lotId,
                ${FIELD_KEYS.map(function (k) { return "auction_sales." + k + " AS " + k; }).join(",\n                ")},
                auction_sales.fieldSources AS fieldSources,
                COALESCE(
                    (
                        SELECT NULLIF(TRIM(equines.lotLabel), '')
                        FROM cattle_lots_equines AS equines
                        WHERE equines.lotId = auction_sales.lotId AND equines.status = 1
                        ORDER BY equines.id DESC
                        LIMIT 1
                    ),
                    CAST(cattle.subId AS CHAR),
                    CAST(auction_sales.lotId AS CHAR)
                ) AS lotLabel,
                (
                    SELECT NULLIF(TRIM(equines.name), '')
                    FROM cattle_lots_equines AS equines
                    WHERE equines.lotId = auction_sales.lotId AND equines.status = 1
                    ORDER BY equines.id DESC
                    LIMIT 1
                ) AS lotName,
                (
                    SELECT NULLIF(TRIM(equines.rp), '')
                    FROM cattle_lots_equines AS equines
                    WHERE equines.lotId = auction_sales.lotId AND equines.status = 1
                    ORDER BY equines.id DESC
                    LIMIT 1
                ) AS lotRp
            FROM auction_sales
            LEFT JOIN cattle ON cattle.id = auction_sales.lotId
            WHERE auction_sales.auctionBuyerId IN (?)
            ORDER BY cattle.subId ASC, auction_sales.lotId ASC
        `,
        [buyerIds]
    );
}

// Avance de un conjunto de lotes: campos urgentes cargados ÷ (8 × lotes).
function progress(sales) {
    const total = sales.length * URGENT_FIELDS.length;
    const missing = sales.reduce(function (acc, s) { return acc + missingFields(s, URGENT_FIELDS).length; }, 0);
    return {
        urgentDone: total - missing,
        urgentTotal: total,
        pct: total ? Math.round(100 * (total - missing) / total) : 0,
        urgentOk: total > 0 && missing === 0,
        allOk: sales.length > 0 && missing === 0 && sales.every(function (s) {
            return missingFields(s, LATER_FIELDS).length === 0;
        }),
    };
}

// Lo que necesita la vista de cada lote.
function saleView(sale) {
    const data = {};
    FIELD_KEYS.forEach(function (k) { data[k] = sale[k] == null ? "" : String(sale[k]); });
    return {
        id: sale.id,
        lotId: sale.lotId,
        lotLabel: sale.lotLabel,
        lotName: sale.lotName || "",
        lotRp: sale.lotRp || "",
        data: data,
        sources: parseSources(sale.fieldSources),
        missingUrgent: missingFields(sale, URGENT_FIELDS).map(function (f) { return f.key; }),
    };
}

// Valida y limpia el valor de un campo. Devuelve { value } o { error }.
function cleanField(field, raw) {
    let value = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
    if (field.key === "rutCi" && value) {
        value = value.replace(/[.\-\s]/g, "");
        if (!/^[0-9]{6,12}$/.test(value)) {
            return { error: "El RUT / CI tiene que tener entre 6 y 12 números, sin puntos ni guiones." };
        }
    }
    if (field.key === "email" && value) {
        value = value.toLowerCase();
        if (!EMAIL_REGEX.test(value)) {
            return { error: "Revisá el mail: no parece una dirección válida." };
        }
    }
    // formaPago fuera de la lista: se controla al guardar (routes/purchases),
    // porque se acepta si es la que ya estaba (la pudo cargar el operador).
    if (value.length > field.max) {
        return { error: field.label + ": puede tener hasta " + field.max + " caracteres." };
    }
    return { value: value };
}

// Estado del comprador después de que cargó datos en la web.
function nextStatus(current, p) {
    if (p.allOk) return "completo";
    if (p.urgentOk) return "urgente_ok";
    // Faltan datos urgentes: el cliente está activo.
    if (["pendiente", "enviado", "error", "urgente_ok", "completo"].indexOf(current) !== -1) return "en_curso";
    return current;
}

module.exports = {
    FIELDS,
    FIELD_KEYS,
    URGENT_FIELDS,
    LATER_FIELDS,
    PAYMENT_METHODS,
    BREEDER_CODE_OPTIONS,
    query,
    db,
    transaction,
    isFieldComplete,
    parseSources,
    joinWithY,
    lotsText,
    sessionCustomer,
    linkByPhone,
    getBuyers,
    getSales,
    progress,
    saleView,
    cleanField,
    nextStatus,
};
