const connection = require('../connection_db');

// Estado de un remate según sus lotes publicados (cattle_complete.statusId = 5;
// los cancelados no cuentan). Mismo criterio que crons/auction-close-notifications.js:
// un remate finalizó cuando cerraron las ofertas de todos sus lotes, o sea
// cuando ya pasó su último auctionEnd. auctionEnd está en hora de Uruguay y la
// base en UTC (de ahí el - 3 HOUR, igual que en el resto del sitio).
//
//   abierto:    auctions.status = 1 y todavía no pasó el último cierre
//               (incluye los que aún no empezaron).
//   finalizado: ya pasó el último cierre, o el remate está inactivo
//               (auctions.status != 1).
const AUCTIONS_WITH_STATE = `
    SELECT
        auctions.*,
        COUNT(DISTINCT cattle_complete.lotId) AS lotsCount,
        DATE_FORMAT(MIN(cattle_complete.auctionStart), '%d/%m/%Y') AS auctionStartDate,
        DATE_FORMAT(MAX(cattle_complete.auctionEnd), '%d/%m/%Y') AS auctionEndDate,
        MAX(cattle_complete.auctionEnd) AS auctionEndMax,
        IF(
            auctions.status = 1 AND MAX(cattle_complete.auctionEnd) > NOW() - INTERVAL 3 HOUR,
            0,
            1
        ) AS isFinished
    FROM auctions
    INNER JOIN cattle_complete ON
        cattle_complete.auctionId = auctions.id AND
        cattle_complete.statusId = 5
`;

function queryAuctions(sql, values, callback) {
    connection.query(sql, values, function (err, results) {
        if (err) {
            console.log(err);
            callback([]);
        }
        else {
            callback(results);
        }
    });
}

function Common() { }

// Remates abiertos: activos y sin terminar (próximos o con ofertas abiertas).
// Son los que muestra la home.
Common.prototype.activeAuctions = function (callback) {
    queryAuctions(
        AUCTIONS_WITH_STATE + `
            WHERE auctions.status = 1
            GROUP BY auctions.id
            HAVING isFinished = 0
            ORDER BY auctions.id ASC
        `,
        [],
        callback
    );
};

// Remates finalizados (activos ya cerrados e inactivos), del más reciente al
// más viejo. Los muestra /remates/finalizados.
Common.prototype.finishedAuctions = function (callback) {
    queryAuctions(
        AUCTIONS_WITH_STATE + `
            GROUP BY auctions.id
            HAVING isFinished = 1
            ORDER BY auctionEndMax DESC, auctions.id DESC
        `,
        [],
        callback
    );
};

// Un remate (abierto o finalizado) con su estado. Sin lotes publicados no se
// devuelve: callback(null).
Common.prototype.auctionById = function (auctionId, callback) {
    queryAuctions(
        AUCTIONS_WITH_STATE + `
            WHERE auctions.id = ?
            GROUP BY auctions.id
        `,
        [auctionId],
        function (results) {
            callback(results.length ? results[0] : null);
        }
    );
};

module.exports = new Common();
