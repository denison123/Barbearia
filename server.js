require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const {
    criarPixMercadoPago,
    consultarPixMercadoPago,
    cancelarPixMercadoPago
} = require('./mercadopagoPix');

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const TIMEZONE_BELEM = 'America/Belem';
const MINUTOS_EXPIRACAO_PIX = Number(process.env.MINUTOS_EXPIRACAO_PIX || 15);
const BASE_URL = (process.env.APP_PUBLIC_URL || `http://localhost:${process.env.PORT || 3050}`).replace(/\/+$/, '');

// Garante a pasta de uploads das fotos da galeria
const pastaGaleria = path.join(__dirname, 'public', 'uploads', 'galeria');
if (!fs.existsSync(pastaGaleria)) {
    fs.mkdirSync(pastaGaleria, { recursive: true });
}

const pool = new Pool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT,
    options: '-c search_path=barbearia,public -c TimeZone=America/Belem'
});

// Garante estruturas necessárias no banco
pool.query('ALTER TABLE servicos ADD COLUMN IF NOT EXISTS ativo BOOLEAN DEFAULT TRUE')
    .catch(err => console.error('Aviso ao verificar coluna ativo em servicos:', err.message));

pool.query(`
    ALTER TABLE agendamentos
        ADD COLUMN IF NOT EXISTS mp_payment_id VARCHAR(80),
        ADD COLUMN IF NOT EXISTS pix_copia_cola TEXT,
        ADD COLUMN IF NOT EXISTS pix_qr_base64 TEXT,
        ADD COLUMN IF NOT EXISTS pix_ticket_url TEXT,
        ADD COLUMN IF NOT EXISTS expira_em TIMESTAMP,
        ADD COLUMN IF NOT EXISTS cancel_token VARCHAR(100),
        ADD COLUMN IF NOT EXISTS estorno_pendente BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS estorno_realizado BOOLEAN NOT NULL DEFAULT FALSE
`).catch(err => console.error('Aviso ao verificar colunas PIX em agendamentos:', err.message));

pool.query(`
    CREATE TABLE IF NOT EXISTS galeria_fotos (
        id SERIAL PRIMARY KEY,
        titulo VARCHAR(120),
        servico_nome VARCHAR(120),
        arquivo VARCHAR(255) NOT NULL,
        criado_em TIMESTAMP DEFAULT NOW()
    )
`).catch(err => console.error('Aviso ao verificar tabela galeria_fotos:', err.message));

// ================= INICIALIZAÇÃO DO WHATSAPP DO BARBEIRO =================
let whatsappPronto = false;
const whatsappClient = new Client({
    authStrategy: new LocalAuth({ clientId: 'barbearia-bot' }),
    puppeteer: {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
});

whatsappClient.on('qr', (qr) => {
    console.log('\n======================================================');
    console.log('ESCANEIE O QR CODE ABAIXO COM O WHATSAPP 91 99943-6343:');
    console.log('======================================================\n');
    qrcode.generate(qr, { small: true });
});

whatsappClient.on('ready', () => {
    whatsappPronto = true;
    console.log('✅ WhatsApp do Barbeiro (91 99943-6343) conectado e pronto para enviar notificações!');
});

whatsappClient.on('disconnected', (reason) => {
    whatsappPronto = false;
    console.log('⚠️ WhatsApp desconectado:', reason);
});

whatsappClient.on('auth_failure', (msg) => {
    whatsappPronto = false;
    console.error('❌ Falha na autenticação do WhatsApp:', msg);
});

process.on('unhandledRejection', (err) => {
    console.error('⚠️ Promessa rejeitada sem tratamento:', err?.message || err);
});

whatsappClient.initialize();

function formatarNumeroBR(telefone) {
    let nums = (telefone || '').replace(/\D/g, '');
    if (!nums.startsWith('55')) nums = '55' + nums;
    return nums;
}

async function aguardarWhatsapp(timeoutMs = 20000) {
    const inicio = Date.now();
    while (!whatsappPronto && (Date.now() - inicio) < timeoutMs) {
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return whatsappPronto;
}

async function notificarCliente(telefone, mensagem) {
    const numeroLimpo = formatarNumeroBR(telefone);

    if (!whatsappPronto) {
        console.log('⏳ Aguardando WhatsApp finalizar inicialização...');
        await aguardarWhatsapp();
    }

    if (!whatsappPronto) {
        console.log(`[AVISO] WhatsApp desconectado. Mensagem pendente para ${numeroLimpo}: ${mensagem}`);
        return { enviado: false, canal: 'OFFLINE', smsFallback: `sms:+${numeroLimpo}?body=${encodeURIComponent(mensagem)}` };
    }

    try {
        let numberDetails = await whatsappClient.getNumberId(numeroLimpo);

        if (!numberDetails && numeroLimpo.length === 13 && numeroLimpo.startsWith('55')) {
            const semNonoDigito = numeroLimpo.slice(0, 4) + numeroLimpo.slice(5);
            numberDetails = await whatsappClient.getNumberId(semNonoDigito);
        }

        if (!numberDetails) {
            console.log(`[SEM WHATSAPP] O número ${numeroLimpo} não possui WhatsApp. Use SMS.`);
            return { enviado: false, canal: 'SEM_WHATSAPP', smsFallback: `sms:+${numeroLimpo}?body=${encodeURIComponent(mensagem)}` };
        }

        await whatsappClient.sendMessage(numberDetails._serialized, mensagem);
        console.log(`[WHATSAPP ENVIADO] Para ${numberDetails._serialized}`);
        return { enviado: true, canal: 'WHATSAPP' };
    } catch (err) {
        console.error('Erro ao enviar WhatsApp:', err.message);
        return { enviado: false, canal: 'ERRO', smsFallback: `sms:+${numeroLimpo}?body=${encodeURIComponent(mensagem)}` };
    }
}

async function notificarBarbeiro(mensagem) {
    if (!whatsappPronto) await aguardarWhatsapp();
    if (!whatsappPronto) return;

    try {
        const meuId = whatsappClient.info?.wid?._serialized;
        const numeroConfig = process.env.BARBEIRO_WHATSAPP;

        if (numeroConfig) {
            await notificarCliente(numeroConfig, mensagem);
        } else if (meuId) {
            await whatsappClient.sendMessage(meuId, mensagem);
            console.log('[NOTIFICAÇÃO BARBEIRO] Enviada para o chat próprio.');
        }
    } catch (err) {
        console.error('Aviso ao notificar barbeiro:', err.message);
    }
}

function obterAgoraBelem() {
    const partes = new Intl.DateTimeFormat('en-CA', {
        timeZone: TIMEZONE_BELEM,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(new Date());

    const mapa = {};
    partes.forEach(p => { mapa[p.type] = p.value; });
    return {
        dataStr: `${mapa.year}-${mapa.month}-${mapa.day}`,
        minutosDoDia: Number(mapa.hour) * 60 + Number(mapa.minute)
    };
}

function horarioJaPassou(dataStr, horaStr) {
    const agoraBelem = obterAgoraBelem();
    if (dataStr < agoraBelem.dataStr) return true;
    if (dataStr > agoraBelem.dataStr) return false;

    const [hora, min] = horaStr.split(':').map(Number);
    const minutosAlvo = hora * 60 + min;
    return minutosAlvo <= agoraBelem.minutosDoDia;
}

function formatarDataHoraAgendamento(ag) {
    const dataRaw = ag.data_agendamento instanceof Date
        ? ag.data_agendamento.toISOString().split('T')[0]
        : String(ag.data_agendamento).slice(0, 10);
    const dataFmt = dataRaw.split('-').reverse().join('/');
    const horaFmt = String(ag.hora_agendamento).slice(0, 5);
    return { dataRaw, dataFmt, horaFmt };
}

async function cancelarPixSeExistir(paymentId) {
    if (!paymentId || !process.env.MP_ACCESS_TOKEN) return;
    try {
        await cancelarPixMercadoPago(paymentId);
        console.log(`[PIX CANCELADO NO MP] Pagamento #${paymentId} cancelado automaticamente.`);
    } catch (err) {
        console.error(`Aviso ao cancelar PIX #${paymentId} no Mercado Pago:`, err.message);
    }
}

// Promove o próximo da fila de espera quando um horário fica livre
async function promoverFilaEspera(dataRaw, horaFmt) {
    const filaRes = await pool.query(`
        SELECT a.*, s.nome AS servico_nome, s.valor
        FROM agendamentos a
        LEFT JOIN servicos s ON a.servico_id = s.id
        WHERE a.data_agendamento = $1 AND a.hora_agendamento = $2 AND a.status = 'FILA_ESPERA'
        ORDER BY a.id ASC LIMIT 1
    `, [dataRaw, horaFmt]);

    if (filaRes.rows.length === 0) return null;

    const proximo = filaRes.rows[0];
    const expiraEm = new Date(Date.now() + MINUTOS_EXPIRACAO_PIX * 60 * 1000);
    let pixInfo = null;

    try {
        pixInfo = await criarPixMercadoPago({
            valor: proximo.valor,
            descricao: `Barbearia 115 - ${proximo.servico_nome}`,
            nomeCliente: proximo.cliente_nome,
            telefoneCliente: proximo.cliente_telefone,
            agendamentoId: proximo.id
        });
    } catch (e) {
        console.error('Aviso ao gerar PIX para fila liberada:', e.message);
    }

    await pool.query(`
        UPDATE agendamentos
        SET status = 'FILA_LIBERADA',
            mp_payment_id = COALESCE($2, mp_payment_id),
            pix_copia_cola = COALESCE($3, pix_copia_cola),
            pix_qr_base64 = COALESCE($4, pix_qr_base64),
            pix_ticket_url = COALESCE($5, pix_ticket_url),
            expira_em = $6
        WHERE id = $1
    `, [
        proximo.id,
        pixInfo?.paymentId || null,
        pixInfo?.pixCopiaCola || null,
        pixInfo?.pixQrBase64 || null,
        pixInfo?.ticketUrl || null,
        expiraEm
    ]);

    const dataFmt = dataRaw.split('-').reverse().join('/');
    const linkCancelar = `${BASE_URL}/?cancelar=${proximo.id}&token=${proximo.cancel_token}`;
    const msgFila =
        `🎉 *VAGA LIBERADA NA FILA DE ESPERA!*\n` +
        `Olá *${proximo.cliente_nome}*, chegou a sua vez para *${dataFmt} às ${horaFmt}* (${proximo.servico_nome} - R$ ${proximo.valor}).\n` +
        `Você tem *${MINUTOS_EXPIRACAO_PIX} minutos* para pagar o PIX e garantir o horário:\n\n` +
        (pixInfo?.pixCopiaCola ? `PIX Copia e Cola:\n\`${pixInfo.pixCopiaCola}\`\n\n` : '') +
        `Assim que o pagamento for identificado, confirmaremos automaticamente!\n` +
        `Caso não possa comparecer, cancele aqui: ${linkCancelar}`;

    await notificarCliente(proximo.cliente_telefone, msgFila);
    return proximo;
}

// Aplica transição automática após consulta ao Mercado Pago ou expiração no banco
async function sincronizarPagamentoAgendamento(agendamentoId) {
    const res = await pool.query(`
        SELECT a.*, s.nome AS servico_nome, s.valor
        FROM agendamentos a
        LEFT JOIN servicos s ON a.servico_id = s.id
        WHERE a.id = $1
    `, [agendamentoId]);

    const ag = res.rows[0];
    if (!ag) return null;

    const { dataRaw, dataFmt, horaFmt } = formatarDataHoraAgendamento(ag);

    if (!['AGUARDANDO_PAGAMENTO', 'FILA_LIBERADA'].includes(ag.status)) {
        return ag;
    }

    let statusMp = null;
    if (ag.mp_payment_id && process.env.MP_ACCESS_TOKEN) {
        try {
            const mp = await consultarPixMercadoPago(ag.mp_payment_id);
            statusMp = mp.status;
        } catch (err) {
            console.error(`Erro ao consultar pagamento MP #${ag.mp_payment_id}:`, err.message);
        }
    }

    // 1. Pagamento aprovado pelo banco/Mercado Pago
    if (statusMp === 'approved') {
        await pool.query("UPDATE agendamentos SET status = 'CONFIRMADO' WHERE id = $1", [ag.id]);

        const linkCancelar = `${BASE_URL}/?cancelar=${ag.id}&token=${ag.cancel_token}`;
        await notificarCliente(
            ag.cliente_telefone,
            `✅ *PAGAMENTO VALIDADO E HORÁRIO CONFIRMADO!*\n` +
            `Olá *${ag.cliente_nome}*, seu pagamento foi confirmado automaticamente! Seu horário na Barbearia 115 está garantido para *${dataFmt} às ${horaFmt}* (${ag.servico_nome}). Te esperamos lá!\n` +
            `Se precisar cancelar, acesse: ${linkCancelar}`
        );

        await notificarBarbeiro(
            `✅ *Pagamento Validado Automaticamente*\n` +
            `Agendamento #${ag.id} • MP ID: ${ag.mp_payment_id}\n` +
            `Serviço: ${ag.servico_nome} (R$ ${ag.valor})\n` +
            `Data/Hora: ${dataFmt} às ${horaFmt}\n` +
            `Cliente: ${ag.cliente_nome}\n` +
            `Status: CONFIRMADO`
        );

        return { ...ag, status: 'CONFIRMADO' };
    }

    // 2. Pagamento cancelado/rejeitado no MP ou tempo expirado no banco
    const expirouNoBanco = ag.expira_em && new Date(ag.expira_em) <= new Date();
    const canceladoNoMp = ['cancelled', 'rejected', 'expired'].includes(statusMp);

    if (expirouNoBanco || canceladoNoMp) {
        const novoStatus = expirouNoBanco ? 'EXPIRADO' : 'CANCELADO';
        await pool.query('UPDATE agendamentos SET status = $1 WHERE id = $2', [novoStatus, ag.id]);

        if (statusMp !== 'cancelled' && statusMp !== 'expired') {
            await cancelarPixSeExistir(ag.mp_payment_id);
        }

        await notificarCliente(
            ag.cliente_telefone,
            `⏳ *PAGAMENTO NÃO CONCLUÍDO / TEMPO EXPIRADO*\n` +
            `Olá *${ag.cliente_nome}*, o prazo para pagamento do horário de *${dataFmt} às ${horaFmt}* (${ag.servico_nome}) encerrou, o PIX foi cancelado e a reserva foi liberada. Se desejar, faça um novo agendamento no site.`
        );

        await notificarBarbeiro(
            `⏳ *Reserva Liberada (${novoStatus})*\n` +
            `Agendamento #${ag.id} • MP ID: ${ag.mp_payment_id || 'N/A'}\n` +
            `Serviço: ${ag.servico_nome}\n` +
            `Data/Hora: ${dataFmt} às ${horaFmt}\n` +
            `Cliente: ${ag.cliente_nome}`
        );

        await promoverFilaEspera(dataRaw, horaFmt);
        return { ...ag, status: novoStatus };
    }

    return ag;
}

// Verificador periódico no banco a cada 15 segundos
setInterval(async () => {
    try {
        const pendentes = await pool.query(`
            SELECT id FROM agendamentos
            WHERE status IN ('AGUARDANDO_PAGAMENTO', 'FILA_LIBERADA')
        `);
        for (const row of pendentes.rows) {
            await sincronizarPagamentoAgendamento(row.id);
        }
    } catch (err) {
        console.error('Erro no verificador automático de pagamentos:', err.message);
    }
}, 15000);

// ================= ROTAS PÚBLICAS (CLIENTE) =================

app.get('/api/servicos', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM servicos WHERE ativo IS NOT FALSE ORDER BY id ASC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/galeria', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM galeria_fotos ORDER BY id DESC');
        const fotos = result.rows.map(f => ({
            ...f,
            url: `/uploads/galeria/${f.arquivo}`
        }));
        res.json(fotos);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/horarios/:data', async (req, res) => {
    const { data } = req.params;
    try {
        const dispRes = await pool.query(
            'SELECT hora_inicio FROM disponibilidade WHERE data_disponivel = $1 AND ativo = TRUE',
            [data]
        );
        const abertos = dispRes.rows.map(r => r.hora_inicio.slice(0, 5));

        const ocupRes = await pool.query(
            `SELECT hora_agendamento FROM agendamentos
             WHERE data_agendamento = $1 AND status IN ('CONFIRMADO', 'AGUARDANDO_PAGAMENTO', 'FILA_LIBERADA')`,
            [data]
        );
        const ocupados = ocupRes.rows.map(r => r.hora_agendamento.slice(0, 5));

        const filaRes = await pool.query(
            `SELECT hora_agendamento, COUNT(*)::int AS qtd
             FROM agendamentos
             WHERE data_agendamento = $1 AND status = 'FILA_ESPERA'
             GROUP BY hora_agendamento`,
            [data]
        );
        const contagemFila = {};
        filaRes.rows.forEach(r => {
            contagemFila[r.hora_agendamento.slice(0, 5)] = r.qtd;
        });

        const grade = [];
        for (let h = 8; h <= 22; h++) {
            const horaStr = `${String(h).padStart(2, '0')}:00`;
            let estado = 'FECHADO';
            const qtdFila = contagemFila[horaStr] || 0;

            if (horarioJaPassou(data, horaStr)) {
                estado = 'PASSADO';
            } else if (abertos.includes(horaStr)) {
                if (!ocupados.includes(horaStr)) {
                    estado = 'DISPONIVEL';
                } else if (qtdFila < 2) {
                    estado = 'OCUPADO';
                } else {
                    estado = 'LOTADO';
                }
            }
            grade.push({ hora: horaStr, estado, qtdFila });
        }
        res.json(grade);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/dias-disponiveis', async (req, res) => {
    try {
        const agoraBelem = obterAgoraBelem();
        const result = await pool.query(
            `SELECT data_disponivel, hora_inicio
             FROM disponibilidade
             WHERE ativo = TRUE AND data_disponivel >= $1::date
             ORDER BY data_disponivel ASC`,
            [agoraBelem.dataStr]
        );

        const diasComHorarioFuturo = new Set();
        for (const row of result.rows) {
            const dataStr = row.data_disponivel instanceof Date
                ? row.data_disponivel.toISOString().split('T')[0]
                : String(row.data_disponivel).slice(0, 10);
            const horaStr = row.hora_inicio.slice(0, 5);
            if (!horarioJaPassou(dataStr, horaStr)) {
                diasComHorarioFuturo.add(dataStr);
            }
        }

        res.json(Array.from(diasComHorarioFuturo));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/agendar', async (req, res) => {
    const { cliente_nome, cliente_telefone, servico_id, data_agendamento, hora_agendamento, tipo } = req.body;
    const statusInicial = tipo === 'FILA' ? 'FILA_ESPERA' : 'AGUARDANDO_PAGAMENTO';

    let agendamento = null;

    try {
        if (horarioJaPassou(data_agendamento, hora_agendamento)) {
            return res.status(400).json({ error: 'Este horário já passou e não está mais disponível.' });
        }

        let posicaoFila = 0;

        if (tipo === 'FILA') {
            const checkFila = await pool.query(
                `SELECT COUNT(*)::int AS qtd FROM agendamentos
                 WHERE data_agendamento = $1 AND hora_agendamento = $2 AND status = 'FILA_ESPERA'`,
                [data_agendamento, hora_agendamento]
            );
            const qtdAtual = checkFila.rows[0].qtd;
            if (qtdAtual >= 2) {
                return res.status(400).json({ error: 'A fila de espera para este horário já atingiu o limite máximo de 2 pessoas.' });
            }
            posicaoFila = qtdAtual + 1;
        } else {
            const conflito = await pool.query(
                `SELECT id FROM agendamentos
                 WHERE data_agendamento = $1 AND hora_agendamento = $2
                   AND status IN ('CONFIRMADO', 'AGUARDANDO_PAGAMENTO', 'FILA_LIBERADA')
                 LIMIT 1`,
                [data_agendamento, hora_agendamento]
            );
            if (conflito.rows.length > 0) {
                return res.status(400).json({ error: 'Este horário acabou de ser reservado por outro cliente.' });
            }
        }

        const servRes = await pool.query('SELECT nome, valor FROM servicos WHERE id = $1 AND ativo IS NOT FALSE', [servico_id]);
        const servico = servRes.rows[0];
        if (!servico) {
            return res.status(404).json({ error: 'Serviço não encontrado ou indisponível no momento.' });
        }

        const cancelToken = crypto.randomBytes(16).toString('hex');
        const expiraEm = tipo === 'FILA'
            ? null
            : new Date(Date.now() + MINUTOS_EXPIRACAO_PIX * 60 * 1000);

        const inserted = await pool.query(
            `INSERT INTO agendamentos
             (cliente_nome, cliente_telefone, servico_id, data_agendamento, hora_agendamento, status, expira_em, cancel_token)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [cliente_nome, cliente_telefone, servico_id, data_agendamento, hora_agendamento, statusInicial, expiraEm, cancelToken]
        );

        agendamento = inserted.rows[0];
        let pixDados = null;

        if (tipo !== 'FILA') {
            pixDados = await criarPixMercadoPago({
                valor: servico.valor,
                descricao: `Barbearia 115 - ${servico.nome}`,
                nomeCliente: cliente_nome,
                telefoneCliente: cliente_telefone,
                agendamentoId: agendamento.id
            });

            const upd = await pool.query(
                `UPDATE agendamentos
                 SET mp_payment_id = $2, pix_copia_cola = $3, pix_qr_base64 = $4, pix_ticket_url = $5
                 WHERE id = $1 RETURNING *`,
                [agendamento.id, pixDados.paymentId, pixDados.pixCopiaCola, pixDados.pixQrBase64, pixDados.ticketUrl]
            );
            agendamento = upd.rows[0];
        }

        const dataFmt = data_agendamento.split('-').reverse().join('/');
        const linkCancelar = `${BASE_URL}/?cancelar=${agendamento.id}&token=${cancelToken}`;
        let textoNotificacao = '';

        if (tipo === 'FILA') {
            textoNotificacao = `Olá *${cliente_nome}*! Você entrou na *FILA DE ESPERA (${posicaoFila}º da fila)* da Barbearia 115 para *${dataFmt} às ${hora_agendamento}* (${servico.nome}). Você não precisa pagar agora. Caso a vaga abra, avisaremos para você pagar o PIX!`;
        } else {
            textoNotificacao =
                `Olá *${cliente_nome}*! Seu pré-agendamento na Barbearia 115 para *${dataFmt} às ${hora_agendamento}* (${servico.nome} - R$ ${servico.valor}) está *PENDENTE DE PAGAMENTO*.\n\n` +
                `⏳ Prazo para pagamento: *${MINUTOS_EXPIRACAO_PIX} minutos*.\n` +
                `PIX Copia e Cola:\n\`${pixDados.pixCopiaCola}\`\n\n` +
                `A validação é automática assim que o banco aprovar o PIX!\n` +
                `Para cancelar: ${linkCancelar}`;
        }

        const notif = await notificarCliente(cliente_telefone, textoNotificacao);

        const statusResumo = tipo === 'FILA'
            ? `Fila de espera (${posicaoFila}º)`
            : `Pendente de pagamento (expira em ${MINUTOS_EXPIRACAO_PIX} min)`;

        await notificarBarbeiro(
            `💈 *Novo Agendamento*\n` +
            `Serviço: ${servico.nome}\n` +
            `Data/Hora: ${dataFmt} às ${hora_agendamento}\n` +
            `Cliente: ${cliente_nome}\n` +
            `Status: ${statusResumo}`
        );

        res.json({
            message: tipo === 'FILA'
                ? `Você entrou na fila de espera (${posicaoFila}º lugar)! Enviamos a confirmação para seu WhatsApp.`
                : `QR Code PIX gerado! Pague em até ${MINUTOS_EXPIRACAO_PIX} minutos para validação automática.`,
            agendamento,
            cancel_token: cancelToken,
            notificacao: notif
        });
    } catch (err) {
        if (agendamento?.id && tipo !== 'FILA') {
            await pool.query('DELETE FROM agendamentos WHERE id = $1', [agendamento.id]).catch(() => {});
        }
        res.status(500).json({ error: err.message });
    }
});

// Consulta o status em tempo real (verifica MP + expiração no banco)
app.get('/api/agendamentos/:id/status', async (req, res) => {
    try {
        const ag = await sincronizarPagamentoAgendamento(req.params.id);
        if (!ag) {
            return res.status(404).json({ error: 'Agendamento não encontrado.' });
        }
        res.json({
            id: ag.id,
            status: ag.status,
            expira_em: ag.expira_em,
            estorno_pendente: ag.estorno_pendente,
            estorno_realizado: ag.estorno_realizado
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Cancelamento pelo cliente -> cancela PIX pendente, libera vaga e notifica barbeiro para estorno se já estava confirmado
app.post('/api/agendamentos/:id/cancelar', async (req, res) => {
    const { id } = req.params;
    const { token } = req.body || {};

    try {
        const busca = await pool.query(`
            SELECT a.*, s.nome AS servico_nome, s.valor
            FROM agendamentos a
            LEFT JOIN servicos s ON a.servico_id = s.id
            WHERE a.id = $1
        `, [id]);

        const ag = busca.rows[0];
        if (!ag) {
            return res.status(404).json({ error: 'Agendamento não encontrado.' });
        }

        if (ag.cancel_token && token !== ag.cancel_token) {
            return res.status(403).json({ error: 'Token de cancelamento inválido.' });
        }

        if (['CANCELADO', 'EXPIRADO'].includes(ag.status)) {
            return res.json({ ok: true, status: ag.status, message: 'Este agendamento já foi cancelado.' });
        }

        const { dataRaw, dataFmt, horaFmt } = formatarDataHoraAgendamento(ag);
        const precisaEstornoManual = ag.status === 'CONFIRMADO';

        await pool.query(
            `UPDATE agendamentos
             SET status = 'CANCELADO', estorno_pendente = $2
             WHERE id = $1`,
            [ag.id, precisaEstornoManual]
        );

        if (!precisaEstornoManual && ag.mp_payment_id) {
            await cancelarPixSeExistir(ag.mp_payment_id);
        }

        await notificarCliente(
            ag.cliente_telefone,
            `❌ *AGENDAMENTO CANCELADO*\n` +
            `Olá *${ag.cliente_nome}*, seu horário de *${dataFmt} às ${horaFmt}* (${ag.servico_nome}) foi cancelado.` +
            (precisaEstornoManual
                ? `\nComo o pagamento já havia sido confirmado, o barbeiro foi notificado para realizar o estorno manual (R$ ${ag.valor}).`
                : '')
        );

        await notificarBarbeiro(
            `❌ *Horário Cancelado pelo Cliente*\n` +
            `Agendamento #${ag.id} • MP ID: ${ag.mp_payment_id || 'N/A'}\n` +
            `Cliente: ${ag.cliente_nome} (${ag.cliente_telefone})\n` +
            `Serviço: ${ag.servico_nome} • Valor: R$ ${ag.valor}\n` +
            `Data/Hora: ${dataFmt} às ${horaFmt}\n` +
            (precisaEstornoManual
                ? `⚠️ *AÇÃO NECESSÁRIA:* Pagamento estava CONFIRMADO. Realize o *ESTORNO MANUAL* no Mercado Pago!`
                : `Pagamento não havia sido confirmado; PIX cancelado e horário liberado automaticamente.`)
        );

        await promoverFilaEspera(dataRaw, horaFmt);

        res.json({
            ok: true,
            status: 'CANCELADO',
            estorno_pendente: precisaEstornoManual,
            message: precisaEstornoManual
                ? 'Agendamento cancelado! O barbeiro foi notificado para realizar o estorno manual.'
                : 'Agendamento cancelado e horário liberado com sucesso!'
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Webhook oficial do Mercado Pago
app.post('/api/webhooks/mercadopago', async (req, res) => {
    res.sendStatus(200);

    try {
        const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.query?.id;
        if (!paymentId) return;

        const busca = await pool.query(
            'SELECT id FROM agendamentos WHERE mp_payment_id = $1 LIMIT 1',
            [String(paymentId)]
        );

        if (busca.rows.length > 0) {
            await sincronizarPagamentoAgendamento(busca.rows[0].id);
        }
    } catch (err) {
        console.error('Erro no webhook do Mercado Pago:', err.message);
    }
});

// ================= ROTAS DO BARBEIRO (ADMIN) =================

const authAdmin = (req, res, next) => {
    if (req.headers['x-admin-password'] === process.env.ADMIN_PASSWORD) next();
    else res.status(401).json({ error: 'Senha incorreta' });
};

app.post('/api/admin/login', (req, res) => {
    if (req.body.senha === process.env.ADMIN_PASSWORD) res.json({ ok: true });
    else res.status(401).json({ error: 'Senha inválida' });
});

app.post('/api/admin/galeria', authAdmin, async (req, res) => {
    const { titulo, servico_nome, imagem_base64 } = req.body;

    if (!imagem_base64 || typeof imagem_base64 !== 'string') {
        return res.status(400).json({ error: 'Selecione uma imagem válida.' });
    }

    const match = imagem_base64.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
    if (!match) {
        return res.status(400).json({ error: 'Formato de imagem não suportado. Use JPG, PNG ou WEBP.' });
    }

    const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
    const buffer = Buffer.from(match[2], 'base64');
    const nomeArquivo = `trabalho_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
    const caminhoCompleto = path.join(pastaGaleria, nomeArquivo);

    try {
        fs.writeFileSync(caminhoCompleto, buffer);
        const result = await pool.query(
            'INSERT INTO galeria_fotos (titulo, servico_nome, arquivo) VALUES ($1, $2, $3) RETURNING *',
            [(titulo || '').trim(), (servico_nome || '').trim(), nomeArquivo]
        );
        res.json({
            message: 'Foto adicionada à vitrine com sucesso!',
            foto: { ...result.rows[0], url: `/uploads/galeria/${nomeArquivo}` }
        });
    } catch (err) {
        if (fs.existsSync(caminhoCompleto)) fs.unlinkSync(caminhoCompleto);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/admin/galeria/:id', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        const busca = await pool.query('SELECT arquivo FROM galeria_fotos WHERE id = $1', [id]);
        if (busca.rows.length === 0) {
            return res.status(404).json({ error: 'Foto não encontrada.' });
        }

        const arquivo = busca.rows[0].arquivo;
        await pool.query('DELETE FROM galeria_fotos WHERE id = $1', [id]);

        const caminhoCompleto = path.join(pastaGaleria, arquivo);
        if (fs.existsSync(caminhoCompleto)) {
            fs.unlinkSync(caminhoCompleto);
        }

        res.json({ message: 'Foto removida com sucesso!' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/admin/servicos', authAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM servicos ORDER BY ativo DESC, id ASC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/servicos', authAdmin, async (req, res) => {
    const { nome, valor } = req.body;
    const nomeLimpo = (nome || '').trim();
    const valorNum = parseFloat(valor);

    if (!nomeLimpo || isNaN(valorNum) || valorNum < 0) {
        return res.status(400).json({ error: 'Informe um nome válido e um valor numérico para o serviço.' });
    }

    try {
        const result = await pool.query(
            'INSERT INTO servicos (nome, valor, ativo) VALUES ($1, $2, TRUE) RETURNING *',
            [nomeLimpo, valorNum.toFixed(2)]
        );
        res.json({ message: 'Serviço adicionado com sucesso!', servico: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/admin/servicos/:id', authAdmin, async (req, res) => {
    const { id } = req.params;
    const { nome, valor } = req.body;
    const nomeLimpo = (nome || '').trim();
    const valorNum = parseFloat(valor);

    if (!nomeLimpo || isNaN(valorNum) || valorNum < 0) {
        return res.status(400).json({ error: 'Informe um nome válido e um valor numérico.' });
    }

    try {
        const result = await pool.query(
            'UPDATE servicos SET nome = $1, valor = $2 WHERE id = $3 RETURNING *',
            [nomeLimpo, valorNum.toFixed(2), id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Serviço não encontrado.' });
        }
        res.json({ message: 'Serviço atualizado com sucesso!', servico: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/admin/servicos/:id/ativo', authAdmin, async (req, res) => {
    const { id } = req.params;
    const { ativo } = req.body;

    try {
        const result = await pool.query(
            'UPDATE servicos SET ativo = $1 WHERE id = $2 RETURNING *',
            [Boolean(ativo), id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Serviço não encontrado.' });
        }
        res.json({
            message: Boolean(ativo) ? 'Serviço reativado!' : 'Serviço inativado!',
            servico: result.rows[0]
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/disponibilidade', authAdmin, async (req, res) => {
    const { data, horarios } = req.body;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM disponibilidade WHERE data_disponivel = $1', [data]);
        for (const h of horarios) {
            await client.query(
                'INSERT INTO disponibilidade (data_disponivel, hora_inicio, ativo) VALUES ($1, $2, TRUE)',
                [data, h]
            );
        }
        await client.query('COMMIT');
        res.json({ message: 'Grade de horários atualizada com sucesso!' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

app.get('/api/admin/agendamentos', authAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT a.*, s.nome AS servico_nome, s.valor
            FROM agendamentos a
            LEFT JOIN servicos s ON a.servico_id = s.id
            ORDER BY a.data_agendamento ASC, a.hora_agendamento ASC, a.id ASC
        `);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/admin/agendamentos/:id/estorno', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        const upd = await pool.query(
            `UPDATE agendamentos
             SET estorno_pendente = FALSE, estorno_realizado = TRUE
             WHERE id = $1 RETURNING *`,
            [id]
        );
        if (upd.rows.length === 0) {
            return res.status(404).json({ error: 'Agendamento não encontrado.' });
        }
        res.json({ ok: true, message: 'Estorno manual marcado como realizado!' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/admin/agendamentos/:id/status', authAdmin, async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    try {
        const atualRes = await pool.query(`
            SELECT a.*, s.nome AS servico_nome, s.valor
            FROM agendamentos a
            LEFT JOIN servicos s ON a.servico_id = s.id
            WHERE a.id = $1
        `, [id]);
        const ag = atualRes.rows[0];
        if (!ag) return res.status(404).json({ error: 'Agendamento não encontrado' });

        await pool.query('UPDATE agendamentos SET status = $1 WHERE id = $2', [status, id]);

        const { dataRaw, dataFmt, horaFmt } = formatarDataHoraAgendamento(ag);
        let alertas = [];

        if (status === 'CONFIRMADO') {
            const msg = `✅ *AGENDAMENTO CONFIRMADO!*\nOlá *${ag.cliente_nome}*, seu horário na Barbearia 115 está confirmado para *${dataFmt} às ${horaFmt}* (${ag.servico_nome}). Te esperamos lá!`;
            const notif = await notificarCliente(ag.cliente_telefone, msg);
            if (!notif.enviado) alertas.push({ cliente: ag.cliente_nome, sms: notif.smsFallback, motivo: notif.canal });

            await notificarBarbeiro(
                `✅ *Agendamento Confirmado*\n` +
                `Serviço: ${ag.servico_nome}\n` +
                `Data/Hora: ${dataFmt} às ${horaFmt}\n` +
                `Cliente: ${ag.cliente_nome}`
            );
        }

        if (status === 'CANCELADO') {
            if (['AGUARDANDO_PAGAMENTO', 'FILA_LIBERADA'].includes(ag.status) && ag.mp_payment_id) {
                await cancelarPixSeExistir(ag.mp_payment_id);
            }
            await promoverFilaEspera(dataRaw, horaFmt);
        }

        res.json({ ok: true, alertas });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 3050;
app.listen(PORT, '0.0.0.0', () => {
    console.log('\n==================================================');
    console.log(`🚀 Servidor da Barbearia rodando!`);
    console.log(`💻 Acesso Local:   http://localhost:${PORT}`);

    const interfaces = os.networkInterfaces();
    for (const nome of Object.keys(interfaces)) {
        for (const iface of interfaces[nome]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                console.log(`📱 Acesso na Rede: http://${iface.address}:${PORT}`);
                console.log(`💈 Painel Admin:   http://${iface.address}:${PORT}/admin.html`);
            }
        }
    }
    console.log('==================================================\n');
});