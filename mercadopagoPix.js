const crypto = require('crypto');

const MP_BASE_URL = 'https://api.mercadopago.com';

function getToken() {
    const token = process.env.MP_ACCESS_TOKEN;
    if (!token) {
        throw new Error('MP_ACCESS_TOKEN não configurado no .env');
    }
    return token;
}

function buildHeaders(idempotencyKey) {
    return {
        'Authorization': `Bearer ${getToken()}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey || crypto.randomUUID()
    };
}

async function criarPixMercadoPago({
    valor,
    descricao,
    nomeCliente,
    telefoneCliente,
    agendamentoId,
    minutosMp = 30
}) {
    const partes = (nomeCliente || 'Cliente').trim().split(/\s+/);
    const firstName = partes[0] || 'Cliente';
    const lastName = partes.slice(1).join(' ') || 'Barbearia115';
    const foneLimpo = String(telefoneCliente || '').replace(/\D/g, '') || '91999999999';
    const mpExpiration = new Date(Date.now() + Math.max(30, minutosMp) * 60 * 1000).toISOString();

    const body = {
        transaction_amount: Number(Number(valor).toFixed(2)),
        description: descricao,
        payment_method_id: 'pix',
        external_reference: String(agendamentoId),
        date_of_expiration: mpExpiration,
        payer: {
            email: `cliente.${foneLimpo}@barbearia115.com.br`,
            first_name: firstName,
            last_name: lastName
        }
    };

    const resp = await fetch(`${MP_BASE_URL}/v1/payments`, {
        method: 'POST',
        headers: buildHeaders(`agendamento-${agendamentoId}-${Date.now()}`),
        body: JSON.stringify(body)
    });

    const data = await resp.json();
    if (!resp.ok) {
        throw new Error(data.message || 'Erro ao gerar PIX no Mercado Pago');
    }

    const tx = data.point_of_interaction?.transaction_data || {};
    return {
        paymentId: String(data.id),
        status: data.status,
        pixCopiaCola: tx.qr_code || '',
        pixQrBase64: tx.qr_code_base64 || '',
        ticketUrl: tx.ticket_url || ''
    };
}

async function consultarPixMercadoPago(paymentId) {
    const resp = await fetch(`${MP_BASE_URL}/v1/payments/${encodeURIComponent(paymentId)}`, {
        method: 'GET',
        headers: buildHeaders()
    });

    const data = await resp.json();
    if (!resp.ok) {
        throw new Error(data.message || 'Erro ao consultar pagamento no Mercado Pago');
    }

    return {
        paymentId: String(data.id),
        status: data.status,
        statusDetail: data.status_detail || '',
        externalReference: data.external_reference || ''
    };
}

async function cancelarPixMercadoPago(paymentId) {
    if (!paymentId) return null;

    const resp = await fetch(`${MP_BASE_URL}/v1/payments/${encodeURIComponent(paymentId)}`, {
        method: 'PUT',
        headers: buildHeaders(`cancel-pix-${paymentId}-${Date.now()}`),
        body: JSON.stringify({ status: 'cancelled' })
    });

    const data = await resp.json();
    if (!resp.ok) {
        throw new Error(data.message || `Falha ao cancelar pagamento ${paymentId} no Mercado Pago`);
    }

    return {
        paymentId: String(data.id),
        status: data.status
    };
}

module.exports = {
    criarPixMercadoPago,
    consultarPixMercadoPago,
    cancelarPixMercadoPago
};