// Avisos por WhatsApp (Meta Tapa) cuando cierran las ofertas por la web:
//
//   auction.offers_closed  a cada cliente que ofertó en un remate, cuando cerraron
//                          las ofertas de todos sus lotes. Un solo aviso por
//                          cliente y remate, con los lotes donde tiene la mayor
//                          oferta y los lotes donde lo superaron. El lote no se
//                          adjudica acá: se define en el remate, que empieza en breve.
//   auction.offers_closed_seller  a cada vendedor (cattle_complete.customerId),
//                          también uno por remate: cerraron las ofertas de sus
//                          lotes, cuál fue la mayor de cada uno, y que en breve
//                          empieza el remate, donde se puede volver a ofertar.
//
// Corre cada 5 minutos (crons/scheduler.js). Revisar varias veces la misma
// ventana de 2 horas no duplica avisos: la idempotencyKey lleva el remate, su
// hora de cierre y el cliente, y Meta Tapa ignora una clave repetida. Si se
// extiende o se reabre (routes/cattle/update.js), el nuevo cierre tiene otra
// clave y se avisa de nuevo.
//
// Los lotes que llegaron al precio de venta directa (salePrice) se cierran en
// el momento y no van al remate: no entran en ninguno de los dos avisos.
//
// auctionEnd está en hora de Uruguay; la base está en UTC (de ahí el - 3 HOUR,
// igual que en el resto del sitio).

const connection = require('../routes/connection_db');
const meta_tapa = require('../helpers/meta-tapa');

const WINDOW_HOURS = 2;

function lotNumber(lot) {
    return String(lot.subId || lot.lotId);
}

function joinWithY(items) {
    if (items.length == 1) return items[0];
    return items.slice(0, -1).join(", ") + " y " + items[items.length - 1];
}

// "el lote 12" / "los lotes 3 y 7" / "los lotes 3, 7 y 12"
function lotsText(lots) {
    return (lots.length == 1 ? "el lote " : "los lotes ") + joinWithY(lots.map((l) => l.lote));
}

// 2.4 -> "USD 2,40"; 850 -> "USD 850"
function priceText(price) {
    const n = Number(price);
    return "USD " + (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(".", ","));
}

// "lote 3: USD 2,40" / "lote 3: USD 2,40; lote 7: sin ofertas; lote 9: USD 850"
// (punto y coma porque los precios llevan coma decimal)
function offersText(lots) {
    return lots.map((l) => "lote " + l.lote + ": " + (l.ofertaMayor != null ? priceText(l.ofertaMayor) : "sin ofertas")).join("; ");
}

// Remates activos (auctions.status = 1) con todos sus lotes publicados ya
// cerrados, cuyo último cierre fue en la ventana.
function closedAuctions(callback) {
    connection.query(
        `
            SELECT
                cattle_complete.auctionId AS auctionId,
                auctions.name AS auctionName,
                DATE_FORMAT(MAX(cattle_complete.auctionEnd), '%Y%m%d%H%i') AS auctionEndKey
            FROM cattle_complete
            INNER JOIN auctions ON auctions.id = cattle_complete.auctionId
            WHERE
                cattle_complete.statusId = 5 AND
                auctions.status = 1
            GROUP BY cattle_complete.auctionId, auctions.name
            HAVING
                MAX(cattle_complete.auctionEnd) <= NOW() - INTERVAL 3 HOUR AND
                MAX(cattle_complete.auctionEnd) > NOW() - INTERVAL 3 HOUR - INTERVAL ? HOUR
        `,
        [
            WINDOW_HOURS,
        ],
        function (err, auctions) {
            if (err) {
                console.log('auction-close-notifications:', err);
                return;
            }
            if (!auctions.length) return;

            const auctionsById = {};
            auctions.forEach((a) => auctionsById[a.auctionId] = a);
            callback(auctionsById);
        }
    );
}

// A cada cliente que ofertó: dónde quedó con la mayor oferta y dónde lo superaron.
function notifyBidders(auctionsById) {
            connection.query(
                `
                    SELECT
                        cattle_complete.auctionId AS auctionId,
                        cattle_complete.lotId AS lotId,
                        cattle_complete.subId AS subId,
                        bidder.customerId AS customerId,
                        bidder.customerName AS customerName,
                        bidder.phoneCountryCode AS phoneCountryCode,
                        bidder.phoneNumber AS phoneNumber,
                        MAX(auctions_bids.price) AS myPrice,
                        top_bid.customerId AS topCustomerId,
                        top_bid.price AS topPrice
                    FROM cattle_complete
                    INNER JOIN auctions_bids ON auctions_bids.lotId = cattle_complete.lotId
                    INNER JOIN customers_complete AS bidder ON bidder.customerId = auctions_bids.customerId
                    INNER JOIN auctions_bids_max ON auctions_bids_max.lotId = cattle_complete.lotId
                    INNER JOIN auctions_bids AS top_bid ON
                        top_bid.id = auctions_bids_max.auctionBidId AND
                        top_bid.lotId = cattle_complete.lotId
                    WHERE
                        cattle_complete.statusId = 5 AND
                        cattle_complete.auctionId IN (?) AND
                        NOT (cattle_complete.salePrice > 0 AND top_bid.price >= cattle_complete.salePrice)
                    GROUP BY
                        cattle_complete.auctionId, cattle_complete.lotId, cattle_complete.subId,
                        bidder.customerId, bidder.customerName, bidder.phoneCountryCode, bidder.phoneNumber,
                        top_bid.customerId, top_bid.price
                    ORDER BY cattle_complete.auctionId, cattle_complete.subId, cattle_complete.lotId
                `,
                [
                    Object.keys(auctionsById).map(Number),
                ],
                function (err, rows) {
                    if (err) {
                        console.log('auction-close-notifications:', err);
                        return;
                    }

                    // Un aviso por cliente y remate.
                    const byCustomer = {};
                    rows.forEach(function (row) {
                        const key = row.auctionId + "-" + row.customerId;
                        if (!byCustomer[key]) {
                            byCustomer[key] = {
                                auction: auctionsById[row.auctionId],
                                customer: row,
                                lotesMayor: [],
                                lotesSuperada: [],
                            };
                        }
                        const lote = { idLote: String(row.lotId), lote: lotNumber(row) };
                        if (row.topCustomerId == row.customerId) {
                            lote.monto = Number(row.topPrice);
                            byCustomer[key].lotesMayor.push(lote);
                        }
                        else {
                            lote.miOferta = Number(row.myPrice);
                            lote.ofertaMayor = Number(row.topPrice);
                            byCustomer[key].lotesSuperada.push(lote);
                        }
                    });

                    Object.keys(byCustomer).forEach(function (key) {
                        const item = byCustomer[key];
                        const telefono = meta_tapa.telefonoE164(item.customer.phoneCountryCode, item.customer.phoneNumber);
                        if (!telefono) return;

                        meta_tapa.enviarEvento(
                            "auction.offers_closed",
                            "remate-" + item.auction.auctionId + "-ofertas-cerradas-" + item.auction.auctionEndKey + "-" + item.customer.customerId,
                            { telefono: telefono, nombre: item.customer.customerName || "", idExterno: String(item.customer.customerId) },
                            {
                                idRemate: String(item.auction.auctionId),
                                remate: item.auction.auctionName || "Agro Oriental",
                                lotesMayor: item.lotesMayor,
                                lotesSuperada: item.lotesSuperada,
                                textoLotesMayor: item.lotesMayor.length ? lotsText(item.lotesMayor) : "",
                                textoLotesSuperada: item.lotesSuperada.length ? lotsText(item.lotesSuperada) : "",
                            }
                        );
                    });
                }
            );
}

// A cada vendedor: cerraron las ofertas de sus lotes y cuál fue la mayor.
function notifySellers(auctionsById) {
    connection.query(
        `
            SELECT
                cattle_complete.auctionId AS auctionId,
                cattle_complete.lotId AS lotId,
                cattle_complete.subId AS subId,
                seller.customerId AS sellerId,
                seller.customerName AS sellerName,
                seller.phoneCountryCode AS sellerPhoneCountryCode,
                seller.phoneNumber AS sellerPhoneNumber,
                auctions_bids.price AS topPrice
            FROM cattle_complete
            INNER JOIN customers_complete AS seller ON seller.customerId = cattle_complete.customerId
            LEFT JOIN auctions_bids_max ON auctions_bids_max.lotId = cattle_complete.lotId
            LEFT JOIN auctions_bids ON
                auctions_bids.id = auctions_bids_max.auctionBidId AND
                auctions_bids.lotId = cattle_complete.lotId
            WHERE
                cattle_complete.statusId = 5 AND
                cattle_complete.auctionId IN (?) AND
                NOT (cattle_complete.salePrice > 0 AND auctions_bids.price IS NOT NULL AND auctions_bids.price >= cattle_complete.salePrice)
            ORDER BY cattle_complete.auctionId, cattle_complete.subId, cattle_complete.lotId
        `,
        [
            Object.keys(auctionsById).map(Number),
        ],
        function (err, rows) {
            if (err) {
                console.log('auction-close-notifications:', err);
                return;
            }

            // Un aviso por vendedor y remate.
            const bySeller = {};
            rows.forEach(function (row) {
                const key = row.auctionId + "-" + row.sellerId;
                if (!bySeller[key]) {
                    bySeller[key] = { auction: auctionsById[row.auctionId], seller: row, lotes: [] };
                }
                bySeller[key].lotes.push({
                    idLote: String(row.lotId),
                    lote: lotNumber(row),
                    ofertaMayor: row.topPrice != null ? Number(row.topPrice) : null,
                });
            });

            Object.keys(bySeller).forEach(function (key) {
                const item = bySeller[key];
                const telefono = meta_tapa.telefonoE164(item.seller.sellerPhoneCountryCode, item.seller.sellerPhoneNumber);
                if (!telefono) return;

                meta_tapa.enviarEvento(
                    "auction.offers_closed_seller",
                    "remate-" + item.auction.auctionId + "-ofertas-cerradas-" + item.auction.auctionEndKey + "-vendedor-" + item.seller.sellerId,
                    { telefono: telefono, nombre: item.seller.sellerName || "", idExterno: String(item.seller.sellerId) },
                    {
                        idRemate: String(item.auction.auctionId),
                        remate: item.auction.auctionName || "Agro Oriental",
                        lotes: item.lotes,
                        textoOfertas: offersText(item.lotes),
                    }
                );
            });
        }
    );
}

function run() {
    closedAuctions(function (auctionsById) {
        notifyBidders(auctionsById);
        notifySellers(auctionsById);
    });
}

module.exports = { run, lotsText, offersText };
