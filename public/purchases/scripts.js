// Datos de la compra en un remate (views/purchases/detail.pug).
// Guarda con POST /usuario/compras/<idRemate>/guardar (routes/purchases).
(function () {
    var form = document.getElementById("purchases-form");
    if (!form) return;

    var auctionId = form.getAttribute("data-auction-id");
    var sameCheckbox = document.getElementById("same-for-all");
    var saving = false;

    function lots() {
        return Array.prototype.slice.call(form.querySelectorAll(".purchases-lot"));
    }

    function sameForAll() {
        return !!(sameCheckbox && sameCheckbox.checked);
    }

    function fieldsOf(lot) {
        return Array.prototype.slice.call(lot.querySelectorAll("input[name], select[name]"));
    }

    function valuesOf(lot) {
        var data = {};
        fieldsOf(lot).forEach(function (input) {
            data[input.name] = input.value;
        });
        return data;
    }

    // Pasa los datos del primer lote a los demás (al destildar "mismos datos",
    // para no perder lo que se escribió en el formulario único).
    function copyFirstToOthers() {
        var all = lots();
        var data = valuesOf(all[0]);
        var suggested = {};
        all[0].querySelectorAll(".purchases-field").forEach(function (wrapper) {
            suggested[wrapper.getAttribute("data-field")] = wrapper.classList.contains("is-suggested");
        });
        all.slice(1).forEach(function (lot) {
            fieldsOf(lot).forEach(function (input) {
                input.value = data[input.name] || "";
                var wrapper = input.closest(".purchases-field");
                wrapper.classList.toggle("is-suggested", !!suggested[input.name]);
            });
        });
    }

    if (sameCheckbox) {
        sameCheckbox.addEventListener("change", function () {
            if (!sameCheckbox.checked) copyFirstToOthers();
            form.classList.toggle("is-same", sameCheckbox.checked);
        });
    }

    // Al tocar un dato sugerido deja de marcarse como sugerido.
    form.addEventListener("input", function (e) {
        var wrapper = e.target.closest && e.target.closest(".purchases-field");
        if (wrapper) wrapper.classList.remove("is-suggested", "has-error");
    });
    form.addEventListener("change", function (e) {
        var wrapper = e.target.closest && e.target.closest(".purchases-field");
        if (wrapper) wrapper.classList.remove("is-suggested", "has-error");
    });

    function showMessage(type, html) {
        var box = document.getElementById("purchases-message");
        box.className = "purchases-alert purchases-alert-" + type;
        box.innerHTML = html;
    }

    function escapeHtml(text) {
        return String(text).replace(/[&<>"']/g, function (c) {
            return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
        });
    }

    function showFieldError(saleId, field, message) {
        var lot = form.querySelector('.purchases-lot[data-sale-id="' + saleId + '"]');
        // Con "mismos datos" el error se muestra en el único formulario visible.
        if (sameForAll() || !lot) lot = lots()[0];
        var wrapper = lot && lot.querySelector('.purchases-field[data-field="' + field + '"]');
        if (!wrapper) return;
        wrapper.classList.add("has-error");
        wrapper.querySelector(".purchases-field-error").textContent = message;
        var input = wrapper.querySelector("input, select");
        if (input) input.focus();
    }

    function updateProgress(progress) {
        var bar = document.getElementById("progress-bar");
        bar.style.width = progress.pct + "%";
        bar.classList.toggle("is-ok", progress.urgentOk);
        document.getElementById("progress-text").textContent =
            progress.urgentDone + " de " + progress.urgentTotal + " datos urgentes completos";
        var banner = document.getElementById("urgent-banner");
        banner.classList.toggle("purchases-alert-success", progress.urgentOk);
        banner.classList.toggle("purchases-alert-warning", !progress.urgentOk);
    }

    // Lo guardado deja de estar "sugerido".
    function updateSources(sales) {
        sales.forEach(function (sale) {
            var lot = form.querySelector('.purchases-lot[data-sale-id="' + sale.id + '"]');
            if (!lot) return;
            lot.querySelectorAll(".purchases-field").forEach(function (wrapper) {
                var key = wrapper.getAttribute("data-field");
                wrapper.classList.toggle("is-suggested", !!sale.data[key] && sale.sources[key] === "sugerido");
            });
        });
    }

    function setSaving(value) {
        saving = value;
        document.getElementById("purchases-save").disabled = value;
        document.getElementById("purchases-saving").classList.toggle("d-none", !value);
    }

    form.addEventListener("submit", function (e) {
        e.preventDefault();
        if (saving) return;

        form.querySelectorAll(".purchases-field.has-error").forEach(function (wrapper) {
            wrapper.classList.remove("has-error");
        });

        var all = lots();
        var shared = sameForAll() ? valuesOf(all[0]) : null;
        var payload = {
            lots: all.map(function (lot) {
                return {
                    saleId: parseInt(lot.getAttribute("data-sale-id"), 10),
                    data: shared || valuesOf(lot),
                };
            }),
        };

        setSaving(true);
        $.ajax({
            url: "/usuario/compras/" + auctionId + "/guardar",
            type: "POST",
            contentType: "application/json",
            dataType: "json",
            data: JSON.stringify(payload),
            timeout: 20000,
        })
            .done(function (reply) {
                if (!reply || !reply.ok) {
                    showMessage("danger", escapeHtml((reply && reply.error) || "No pudimos guardar tus datos. Probá de nuevo."));
                    return;
                }
                updateProgress(reply.progress);
                updateSources(reply.sales || []);
                if (sameForAll()) copyFirstToOthers();
                if (!reply.changed) {
                    showMessage("success", "No había cambios para guardar.");
                }
                else if (reply.progress.urgentOk) {
                    showMessage("success", "<b>¡Listo! Guardamos tus datos.</b> Ya tenemos todo lo urgente para despachar el animal.");
                }
                else {
                    showMessage("warning", "<b>Guardamos lo que cargaste.</b> Todavía faltan datos urgentes: completalos para que podamos despachar el animal.");
                }
            })
            .fail(function (xhr) {
                var reply = xhr.responseJSON;
                if (xhr.status == 401) {
                    showMessage("danger", 'Tu sesión venció. <a href="/usuario/compras/' + encodeURIComponent(auctionId) + '">Ingresá de nuevo</a> y volvé a guardar.');
                    return;
                }
                if (reply && reply.field) {
                    showFieldError(reply.saleId, reply.field, reply.error);
                }
                showMessage("danger", escapeHtml((reply && reply.error) || "No pudimos guardar tus datos. Revisá tu conexión y probá de nuevo."));
            })
            .always(function () {
                setSaving(false);
            });
    });
})();
