// Avisos de la web al backoffice (gestion.agrooriental.uy). Ver "Web →
// backoffice" en docs/compradores-post-remate.md del backoffice.
//
// Configuración (las variables de entorno tienen prioridad sobre el archivo):
//   BACKOFFICE_NOTIFY_URL     ej. https://gestion.agrooriental.uy/api/integraciones/remates-web/compra-actualizada
//   BACKOFFICE_NOTIFY_SECRET  el mismo valor que webSecret en meta_tapa_config.json del backoffice
// o el archivo backoffice_config.json en la raíz (no se versiona; ver
// backoffice_config.example.json).
//
// Usa el módulo https y no fetch porque producción corre Node 14.

const https = require('https');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TIMEOUT_MS = 5000;

function leerConfig() {
    let archivo = {};
    try {
        archivo = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'backoffice_config.json'), 'utf8'));
    }
    catch (e) {
        // Sin archivo: se usan solo las variables de entorno.
    }
    return {
        url: process.env.BACKOFFICE_NOTIFY_URL || archivo.url || '',
        secret: process.env.BACKOFFICE_NOTIFY_SECRET || archivo.secret || '',
    };
}

const config = leerConfig();
if (!config.url || !config.secret) {
    console.error('Backoffice: falta BACKOFFICE_NOTIFY_URL / BACKOFFICE_NOTIFY_SECRET (o backoffice_config.json). No se va a avisar cuando un comprador carga sus datos.');
}

// "sha256=<hex>" del cuerpo crudo con el secreto compartido.
function firma(cuerpo) {
    return 'sha256=' + crypto.createHmac('sha256', config.secret).update(cuerpo, 'utf8').digest('hex');
}

// Avisa que un comprador cargó datos en la web. No espera la respuesta ni
// lanza: si falla, queda en el log (el backoffice igual ve los datos al
// recargar el remate).
function compraActualizada(auctionBuyerId) {
    if (!config.url || !config.secret) {
        console.error('Backoffice: aviso de compra', auctionBuyerId, 'sin configurar (BACKOFFICE_NOTIFY_URL / BACKOFFICE_NOTIFY_SECRET o backoffice_config.json)');
        return;
    }

    let url;
    try {
        url = new URL(config.url);
    }
    catch (e) {
        console.error('Backoffice: URL inválida', config.url);
        return;
    }

    const cuerpo = JSON.stringify({ auctionBuyerId: Number(auctionBuyerId) });
    const req = (url.protocol === 'http:' ? http : https).request(
        url,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(cuerpo),
                'X-Firma': firma(cuerpo),
            },
            timeout: TIMEOUT_MS,
        },
        (res) => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
                console.error('Backoffice: aviso de compra', auctionBuyerId, 'respondió', res.statusCode);
            }
            // Se descarta el cuerpo para liberar la conexión.
            res.resume();
        }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => {
        console.error('Backoffice: aviso de compra', auctionBuyerId, err.message);
    });
    req.write(cuerpo);
    req.end();
}

module.exports = { compraActualizada };
