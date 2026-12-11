// /usuario/compras: el comprador de un remate completa los datos de cada lote
// que compró (facturación y envío). El link le llega por WhatsApp desde el
// backoffice: https://equinos.agrooriental.uy/usuario/compras/<idRemate>.
//
// Pide sesión (middlewares/authentication.js), pero también la pueden usar
// clientes que todavía no aprobó Agro Oriental: muchos compradores se
// registran recién al abrir el link.

const express = require('express');
const router = express.Router();
const common_gral = require('../common_gral');
const purchases = require('./common');
const backoffice = require('../../helpers/backoffice');

function handleError(res, err, json) {
    console.log("compras", err);
    if (json) {
        return res.status(500).json({ ok: false, error: "No pudimos guardar tus datos. Probá de nuevo en un rato." });
    }
    res.status(500).render('purchases/list', { auctions: [], loadError: true, phoneDisplay: "" });
}

// Lista de remates en los que compró.
router.get('/', function (req, res, next) {
    (async function () {
        const customer = await purchases.sessionCustomer(req.sessionID);
        if (!customer) return res.redirect('/ingresar');

        await purchases.linkByPhone(customer);
        const buyers = await purchases.getBuyers(customer);
        const sales = await purchases.getSales(null, buyers.map(function (b) { return b.id; }));

        // Un remate puede tener más de un comprador del mismo cliente (por
        // cuenta y por teléfono): se agrupan por remate.
        const auctions = [];
        const byAuction = {};
        buyers.forEach(function (b) {
            if (!byAuction[b.auctionId]) {
                byAuction[b.auctionId] = { auctionId: b.auctionId, auctionName: b.auctionName || ("Remate " + b.auctionId), buyerIds: [] };
                auctions.push(byAuction[b.auctionId]);
            }
            byAuction[b.auctionId].buyerIds.push(b.id);
        });
        auctions.forEach(function (a) {
            const own = sales.filter(function (s) { return a.buyerIds.indexOf(s.auctionBuyerId) !== -1; });
            a.lotsCount = own.length;
            a.progress = purchases.progress(own);
        });

        common_gral.renderSavingSession(req, res, 'purchases/list', {
            auctions: auctions.filter(function (a) { return a.lotsCount > 0; }),
            phoneDisplay: customer.phoneDisplay,
        });
    })().catch(function (err) { handleError(res, err); });
});

// Formulario de los lotes de un remate.
router.get('/:auctionId(\\d+)', function (req, res, next) {
    const auctionId = parseInt(req.params.auctionId, 10);
    (async function () {
        const customer = await purchases.sessionCustomer(req.sessionID);
        if (!customer) return res.redirect('/ingresar');

        await purchases.linkByPhone(customer);
        const buyers = await purchases.getBuyers(customer, auctionId);
        const sales = await purchases.getSales(null, buyers.map(function (b) { return b.id; }));
        const views = sales.map(purchases.saleView);

        // "Usar los mismos datos para todos los lotes" viene marcado solo si los
        // lotes ya tienen datos y son iguales. Los datos son por lote (se puede
        // comprar para firmas distintas): con los lotes vacíos viene sin marcar.
        const sameForAll = views.length > 1 &&
            purchases.FIELD_KEYS.some(function (k) { return String(views[0].data[k] || "").trim(); }) &&
            views.every(function (v) {
                return purchases.FIELD_KEYS.every(function (k) { return v.data[k] === views[0].data[k]; });
            });

        common_gral.renderSavingSession(req, res, 'purchases/detail', {
            auctionId: auctionId,
            auctionName: buyers.length ? (buyers[0].auctionName || ("Remate " + auctionId)) : "",
            sales: views,
            sameForAll: sameForAll,
            allLotsTitle: purchases.lotsText(views.map(function (v) { return v.lotLabel; })),
            progress: purchases.progress(sales),
            urgentFields: purchases.URGENT_FIELDS,
            laterFields: purchases.LATER_FIELDS,
            paymentMethods: purchases.PAYMENT_METHODS,
            breederOptions: purchases.BREEDER_CODE_OPTIONS,
            phoneDisplay: customer.phoneDisplay,
        });
    })().catch(function (err) { handleError(res, err); });
});

// Guarda los datos de uno o más lotes del remate.
// Cuerpo: { lots: [ { saleId, data: { <campo>: <valor>, ... } } ] }
router.post('/:auctionId(\\d+)/guardar', function (req, res, next) {
    const auctionId = parseInt(req.params.auctionId, 10);
    (async function () {
        const customer = await purchases.sessionCustomer(req.sessionID);
        if (!customer) {
            return res.status(401).json({ ok: false, error: "Tu sesión venció. Recargá la página e ingresá de nuevo." });
        }

        // Validación del cuerpo, antes de tocar la base.
        const lots = req.body && Array.isArray(req.body.lots) ? req.body.lots : null;
        if (!lots || !lots.length || lots.length > 200) {
            return res.status(400).json({ ok: false, error: "No llegaron datos para guardar." });
        }
        const changesBySale = {};
        for (let i = 0; i < lots.length; i++) {
            const lot = lots[i] || {};
            const saleId = parseInt(lot.saleId, 10);
            if (!saleId || !lot.data || typeof lot.data !== "object") {
                return res.status(400).json({ ok: false, error: "No llegaron datos para guardar." });
            }
            const values = {};
            for (let j = 0; j < purchases.FIELDS.length; j++) {
                const field = purchases.FIELDS[j];
                if (!Object.prototype.hasOwnProperty.call(lot.data, field.key)) continue;
                const cleaned = purchases.cleanField(field, lot.data[field.key]);
                if (cleaned.error) {
                    return res.status(400).json({ ok: false, error: cleaned.error, saleId: saleId, field: field.key });
                }
                values[field.key] = cleaned.value;
            }
            changesBySale[saleId] = values;
        }

        await purchases.linkByPhone(customer);
        const buyers = await purchases.getBuyers(customer, auctionId);
        if (!buyers.length) {
            return res.status(404).json({ ok: false, error: "No encontramos compras tuyas en este remate." });
        }
        const buyerIds = buyers.map(function (b) { return b.id; });

        const result = await purchases.transaction(async function (conn) {
            // Bloquea a los compradores y sus lotes mientras se guardan (el
            // backoffice puede estar cargando datos al mismo tiempo).
            const lockedBuyers = await purchases.query(
                conn,
                `SELECT id, status FROM auction_buyers WHERE id IN (?) FOR UPDATE`,
                [buyerIds]
            );
            const statusByBuyer = {};
            lockedBuyers.forEach(function (b) { statusByBuyer[b.id] = b.status; });
            await purchases.query(
                conn,
                `SELECT id FROM auction_sales WHERE auctionBuyerId IN (?) FOR UPDATE`,
                [buyerIds]
            );
            const sales = await purchases.getSales(conn, buyerIds);
            const salesById = {};
            sales.forEach(function (s) { salesById[s.id] = s; });

            // Todos los lotes tienen que ser de este cliente y de este remate.
            const saleIds = Object.keys(changesBySale);
            for (let i = 0; i < saleIds.length; i++) {
                if (!salesById[saleIds[i]]) {
                    const e = new Error("lote ajeno");
                    e.forbidden = true;
                    throw e;
                }
            }

            // touchedByBuyer[buyerId] = { lots: [lotLabel], fields: { key: true } }
            // En el orden de los lotes (getSales), para el texto del evento.
            const toSave = sales.filter(function (s) { return Object.prototype.hasOwnProperty.call(changesBySale, s.id); });
            const touchedByBuyer = {};
            for (let i = 0; i < toSave.length; i++) {
                const sale = toSave[i];
                const values = changesBySale[sale.id];
                const sources = purchases.parseSources(sale.fieldSources);
                const sets = [];
                const params = [];
                const touched = [];

                purchases.FIELDS.forEach(function (field) {
                    if (!Object.prototype.hasOwnProperty.call(values, field.key)) return;
                    const value = values[field.key];
                    const old = sale[field.key] == null ? "" : String(sale[field.key]);
                    const changed = value !== old;
                    if (field.key === "formaPago" && changed && value && purchases.PAYMENT_METHODS.indexOf(value) === -1) {
                        const e = new Error("forma de pago inválida");
                        e.validation = { ok: false, error: "Elegí una forma de pago de la lista.", saleId: sale.id, field: field.key };
                        throw e;
                    }
                    // Lo que cambió, y lo precargado que el cliente confirmó. Lo
                    // que cargó el operador y el cliente dejó igual sigue siendo
                    // del operador.
                    const confirmed = !changed && value !== "" && sources[field.key] !== "operador" && sources[field.key] !== "cliente_web";
                    if (!changed && !confirmed) return;

                    if (changed) {
                        sets.push(field.key + " = ?");
                        params.push(value);
                        sale[field.key] = value;
                    }
                    sources[field.key] = "cliente_web";
                    touched.push(field.key);
                });

                if (!touched.length) continue;

                sets.push("fieldSources = ?", "updatedBy = NULL");
                params.push(JSON.stringify(sources), sale.id);
                await purchases.query(
                    conn,
                    `UPDATE auction_sales SET ${sets.join(", ")} WHERE id = ?`,
                    params
                );
                sale.fieldSources = JSON.stringify(sources);

                if (!touchedByBuyer[sale.auctionBuyerId]) {
                    touchedByBuyer[sale.auctionBuyerId] = { lots: [], fields: {} };
                }
                touchedByBuyer[sale.auctionBuyerId].lots.push(String(sale.lotLabel));
                touched.forEach(function (k) { touchedByBuyer[sale.auctionBuyerId].fields[k] = true; });
            }

            // Estado y evento de cada comprador que cambió algo.
            const touchedBuyerIds = Object.keys(touchedByBuyer).map(Number);
            for (let i = 0; i < touchedBuyerIds.length; i++) {
                const buyerId = touchedBuyerIds[i];
                const own = sales.filter(function (s) { return s.auctionBuyerId === buyerId; });
                const p = purchases.progress(own);
                await purchases.query(
                    conn,
                    `
                        UPDATE auction_buyers SET
                            status = ?,
                            lastActivityAt = UTC_TIMESTAMP(),
                            urgentCompletedAt = IF(?, IFNULL(urgentCompletedAt, UTC_TIMESTAMP()), NULL),
                            completedAt = IF(?, IFNULL(completedAt, UTC_TIMESTAMP()), NULL)
                        WHERE id = ?
                    `,
                    [
                        purchases.nextStatus(statusByBuyer[buyerId], p),
                        p.urgentOk ? 1 : 0,
                        p.allOk ? 1 : 0,
                        buyerId,
                    ]
                );

                const labels = purchases.FIELDS
                    .filter(function (f) { return touchedByBuyer[buyerId].fields[f.key]; })
                    .map(function (f) { return f.label; });
                await purchases.query(
                    conn,
                    `
                        INSERT INTO auction_buyer_messages
                            (auctionBuyerId, direction, channel, kind, body, created_at)
                        VALUES (?, 'in', 'web', 'evento', ?, UTC_TIMESTAMP())
                    `,
                    [
                        buyerId,
                        "Completó datos en la web: " + purchases.lotsText(touchedByBuyer[buyerId].lots) + " (" + labels.join(", ") + ")",
                    ]
                );
            }

            return { sales: sales, touchedBuyerIds: touchedBuyerIds };
        });

        // Aviso al backoffice, sin esperar la respuesta.
        result.touchedBuyerIds.forEach(function (buyerId) {
            backoffice.compraActualizada(buyerId);
        });

        res.json({
            ok: true,
            changed: result.touchedBuyerIds.length > 0,
            progress: purchases.progress(result.sales),
            sales: result.sales.map(purchases.saleView),
        });
    })().catch(function (err) {
        if (err && err.validation) {
            return res.status(400).json(err.validation);
        }
        if (err && err.forbidden) {
            return res.status(403).json({ ok: false, error: "Ese lote no es de una compra tuya. Recargá la página." });
        }
        handleError(res, err, true);
    });
});

module.exports = router;
