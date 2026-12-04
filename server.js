require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT,
    options: '-c search_path=barbearia,public'
});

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

whatsappClient.initialize();

// Função auxiliar para formatar número brasileiro (55 + DDD + Numero)
function formatarNumeroBR(telefone) {
    let nums = telefone.replace(/\D/g, '');
    if (!nums.startsWith('55')) nums = '55' + nums;
    return nums;
}

// Aguarda até 20s caso o WhatsApp ainda esteja inicializando
async function aguardarWhatsapp(timeoutMs = 20000) {
    const inicio = Date.now();
    while (!whatsappPronto && (Date.now() - inicio) < timeoutMs) {
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return whatsappPronto;
}

async function notificarCliente(telefone, mensagem) {
    const numeroLimpo = formatarNumeroBR(telefone);

    // Se acabou de ligar o servidor, aguarda o WhatsApp terminar de carregar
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

// ================= ROTAS PÚBLICAS (CLIENTE) =================

app.get('/api/servicos', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM servicos ORDER BY id');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Função auxiliar para verificar se uma data/hora já passou
function horarioJaPassou(dataStr, horaStr) {
    const agora = new Date();
    const [ano, mes, dia] = dataStr.split('-').map(Number);
    const [hora, min] = horaStr.split(':').map(Number);
    const dataHorario = new Date(ano, mes - 1, dia, hora, min, 0);
    return dataHorario <= agora;
}

// 2. Consultar horários de uma data específica (08h às 22h)
app.get('/api/horarios/:data', async (req, res) => {
    const { data } = req.params;
    try {
        const dispRes = await pool.query(
            'SELECT hora_inicio FROM disponibilidade WHERE data_disponivel = $1 AND ativo = TRUE',
            [data]
        );
        const abertos = dispRes.rows.map(r => r.hora_inicio.slice(0, 5));

        // Horários com titular (Confirmado, Aguardando Pagamento ou Fila Liberada)
        const ocupRes = await pool.query(
            `SELECT hora_agendamento FROM agendamentos 
             WHERE data_agendamento = $1 AND status IN ('CONFIRMADO', 'AGUARDANDO_PAGAMENTO', 'FILA_LIBERADA')`,
            [data]
        );
        const ocupados = ocupRes.rows.map(r => r.hora_agendamento.slice(0, 5));

        // Conta quantas pessoas estão na FILA_ESPERA por horário nesse dia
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
                    estado = 'OCUPADO'; // Ainda cabe na fila (0/2 ou 1/2)
                } else {
                    estado = 'LOTADO';  // Limite de 2 pessoas na fila atingido
                }
            }
            grade.push({ hora: horaStr, estado, qtdFila });
        }
        res.json(grade);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Listar todas as datas futuras que possuem horários abertos pelo barbeiro
app.get('/api/dias-disponiveis', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT data_disponivel, hora_inicio 
             FROM disponibilidade 
             WHERE ativo = TRUE AND data_disponivel >= CURRENT_DATE
             ORDER BY data_disponivel ASC`
        );

        const diasComHorarioFuturo = new Set();
        for (const row of result.rows) {
            const dataStr = row.data_disponivel.toISOString().split('T')[0];
            const horaStr = row.hora_inicio.slice(0, 5);
            // Só considera o dia disponível se houver pelo menos 1 horário que ainda não passou
            if (!horarioJaPassou(dataStr, horaStr)) {
                diasComHorarioFuturo.add(dataStr);
            }
        }

        res.json(Array.from(diasComHorarioFuturo));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Solicitar Agendamento ou Entrar na Fila de Espera (Com disparo automático)
app.post('/api/agendar', async (req, res) => {
    const { cliente_nome, cliente_telefone, servico_id, data_agendamento, hora_agendamento, tipo } = req.body;
    const statusInicial = tipo === 'FILA' ? 'FILA_ESPERA' : 'AGUARDANDO_PAGAMENTO';

    try {
        if (horarioJaPassou(data_agendamento, hora_agendamento)) {
            return res.status(400).json({ error: 'Este horário já passou e não está mais disponível.' });
        }

        let posicaoFila = 0;

        // Trava de limite máximo de 2 pessoas na fila de espera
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
        }

        const servRes = await pool.query('SELECT nome, valor FROM servicos WHERE id = $1', [servico_id]);
        const servico = servRes.rows[0];

        const result = await pool.query(
            `INSERT INTO agendamentos (cliente_nome, cliente_telefone, servico_id, data_agendamento, hora_agendamento, status)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [cliente_nome, cliente_telefone, servico_id, data_agendamento, hora_agendamento, statusInicial]
        );

        const dataFmt = data_agendamento.split('-').reverse().join('/');
        let textoNotificacao = '';

        if (tipo === 'FILA') {
            textoNotificacao = `Olá *${cliente_nome}*! Você entrou na *FILA DE ESPERA (${posicaoFila}º da fila)* da Barbearia Style para o dia *${dataFmt} às ${hora_agendamento}* (${servico.nome}). Você não precisa pagar agora. Caso o horário vague, chamaremos por ordem de chegada para você confirmar com o PIX!`;
        } else {
            textoNotificacao = `Olá *${cliente_nome}*! Seu agendamento na Barbearia Style para *${dataFmt} às ${hora_agendamento}* (${servico.nome} - R$ ${servico.valor}) está *PENDENTE AGUARDANDO PAGAMENTO*.\n\nChave PIX: *barbearia@pix.com.br*\nEnvie o comprovante por aqui para confirmarmos seu horário!`;
        }

        const notif = await notificarCliente(cliente_telefone, textoNotificacao);

        res.json({
            message: tipo === 'FILA'
                ? `Você entrou na fila de espera (${posicaoFila}º lugar)! Enviamos a confirmação para seu WhatsApp.`
                : 'Pré-agendamento realizado! Enviamos os dados do PIX para o seu WhatsApp.',
            agendamento: result.rows[0],
            notificacao: notif
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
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
            ORDER BY a.data_agendamento ASC, a.hora_agendamento ASC, a.criado_em ASC
        `);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Atualizar status + Notificações Automáticas + Promoção da Fila de Espera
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

        const dataFmt = ag.data_agendamento.toISOString().split('T')[0].split('-').reverse().join('/');
        const horaFmt = ag.hora_agendamento.slice(0, 5);
        let alertas = [];

        // 1. Se o pagamento foi validado -> Notifica CONFIRMAÇÃO
        if (status === 'CONFIRMADO') {
            const msg = `✅ *AGENDAMENTO CONFIRMADO!*\nOlá *${ag.cliente_nome}*, recebemos seu pagamento! Seu horário na Barbearia Style está confirmado para *${dataFmt} às ${horaFmt}* (${ag.servico_nome}). Te esperamos lá!`;
            const notif = await notificarCliente(ag.cliente_telefone, msg);
            if (!notif.enviado) alertas.push({ cliente: ag.cliente_nome, sms: notif.smsFallback, motivo: notif.canal });
        }

        // 2. Se houve CANCELAMENTO -> Busca o 1º da fila de espera desse mesmo dia/hora e promove!
        if (status === 'CANCELADO') {
            const filaRes = await pool.query(`
        SELECT a.*, s.nome AS servico_nome, s.valor 
        FROM agendamentos a
        LEFT JOIN servicos s ON a.servico_id = s.id
        WHERE a.data_agendamento = $1 AND a.hora_agendamento = $2 AND a.status = 'FILA_ESPERA'
        ORDER BY a.id ASC LIMIT 1
    `, [ag.data_agendamento, ag.hora_agendamento]);

            if (filaRes.rows.length > 0) {
                const proximo = filaRes.rows[0];
                await pool.query("UPDATE agendamentos SET status = 'FILA_LIBERADA' WHERE id = $1", [proximo.id]);

                const msgFila = `🎉 *VAGA LIBERADA NA FILA DE ESPERA!*\nOlá *${proximo.cliente_nome}*, chegou a sua vez na fila de espera para o horário de *${dataFmt} às ${horaFmt}* (${proximo.servico_nome} - R$ ${proximo.valor})!\n\nSeu horário está *AGUARDANDO PAGAMENTO*. Faça o PIX para *barbearia@pix.com.br* e envie o comprovante aqui para confirmar!`;
                const notif = await notificarCliente(proximo.cliente_telefone, msgFila);
                if (!notif.enviado) alertas.push({ cliente: proximo.cliente_nome, sms: notif.smsFallback, motivo: notif.canal });
            }
        }

        res.json({ ok: true, alertas });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const os = require('os');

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