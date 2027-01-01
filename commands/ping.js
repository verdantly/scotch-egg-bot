const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits, GuildScheduledEventStatus } = require('discord.js');
const { t, getNormalizedLocale } = require('../i18n.js');
const { eventDb } = require('../storage.js');
const { findEventIdByThread, collectEventAttendees } = require('../services/threads.js');

const COOLDOWN_MS = 5 * 60 * 1000;
const threadCooldowns = new Map();

function clearCooldowns() {
    threadCooldowns.clear();
}

function chunkMentions(header, userIds, maxLen = 2000) {
    const chunks = [];
    let currentContent = header;
    let currentIds = [];

    for (const userId of userIds) {
        const mention = `<@${userId}>`;
        const separator = currentIds.length > 0 ? ' ' : '';
        if (currentContent.length + separator.length + mention.length > maxLen && currentIds.length > 0) {
            chunks.push({ content: currentContent, userIds: currentIds });
            currentContent = mention;
            currentIds = [userId];
        } else {
            currentContent += separator + mention;
            currentIds.push(userId);
        }
    }

    if (currentIds.length > 0) {
        chunks.push({ content: currentContent, userIds: currentIds });
    }

    return chunks;
}

module.exports = {
    COOLDOWN_MS,
    threadCooldowns,
    clearCooldowns,
    chunkMentions,
    data: new SlashCommandBuilder()
        .setName('ping')
        .setNameLocalizations({
            'es-ES': 'mencionar',
            'de': 'ping',
            'fr': 'mentionner',
            'pt-BR': 'mencionar'
        })
        .setDescription('Mention everyone signed up for this event in its discussion thread.')
        .setDescriptionLocalizations({
            'es-ES': 'Menciona a todos los inscritos en este evento dentro de su hilo de discusión.',
            'de': 'Erwähne alle für dieses Event angemeldeten Personen im Diskussionsthread.',
            'fr': 'Mentionnez toutes les personnes inscrites à cet événement dans son fil de discussion.',
            'pt-BR': 'Mencione todos os inscritos neste evento no tópico de discussão.'
        })
        .addStringOption(option =>
            option.setName('message')
                .setNameLocalizations({
                    'es-ES': 'mensaje',
                    'de': 'nachricht',
                    'fr': 'message',
                    'pt-BR': 'mensagem'
                })
                .setDescription('Optional message to include with the mention')
                .setDescriptionLocalizations({
                    'es-ES': 'Mensaje opcional para incluir con la mención',
                    'de': 'Optionale Nachricht für die Erwähnung',
                    'fr': 'Message facultatif à inclure avec la mention',
                    'pt-BR': 'Mensagem opcional para incluir com a menção'
                })
                .setMaxLength(1000)
                .setRequired(false))
        .setDMPermission(false),
    async execute(interaction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const userLocale = getNormalizedLocale(interaction.locale);

        const isThread = interaction.channel && typeof interaction.channel.isThread === 'function' && interaction.channel.isThread();
        if (!isThread) {
            return interaction.editReply({ content: t(userLocale, 'ping_not_event_thread') });
        }

        const eventId = findEventIdByThread(interaction.channelId, interaction.guildId);
        if (!eventId) {
            return interaction.editReply({ content: t(userLocale, 'ping_not_event_thread') });
        }

        const event = await interaction.guild.scheduledEvents.fetch(eventId).catch(() => null);
        if (!event || (event.status !== GuildScheduledEventStatus.Scheduled && event.status !== GuildScheduledEventStatus.Active && event.status !== 1 && event.status !== 2)) {
            return interaction.editReply({ content: t(userLocale, 'remind_inactive') });
        }

        const eventData = eventDb[eventId] || null;
        const { allIds, activeIds } = await collectEventAttendees(event, eventData);

        const isAdmin = !!(interaction.member && interaction.member.permissions && typeof interaction.member.permissions.has === 'function'
            && interaction.member.permissions.has(PermissionFlagsBits.ManageGuild));
        const isHost = !!(event.creatorId && interaction.user && event.creatorId === interaction.user.id);
        const isAttendee = !!(interaction.user && allIds.has(interaction.user.id));

        if (!isAdmin && !isHost && !isAttendee) {
            return interaction.editReply({ content: t(userLocale, 'ping_not_authorized') });
        }

        const now = Date.now();
        const expiresAt = threadCooldowns.get(interaction.channelId);
        if (!isAdmin && expiresAt && now < expiresAt) {
            const retryTime = `<t:${Math.ceil(expiresAt / 1000)}:R>`;
            return interaction.editReply({ content: t(userLocale, 'ping_cooldown', { time: retryTime }) });
        }

        const recipients = activeIds.filter(id => id !== interaction.user.id);
        if (recipients.length === 0) {
            return interaction.editReply({ content: t(userLocale, 'ping_no_attendees') });
        }

        const botMember = interaction.guild?.members?.me;
        if (botMember && typeof interaction.channel.permissionsFor === 'function') {
            const perms = interaction.channel.permissionsFor(botMember);
            if (perms && !perms.has(PermissionFlagsBits.SendMessagesInThreads) && !perms.has(PermissionFlagsBits.SendMessages)) {
                return interaction.editReply({ content: t(userLocale, 'ping_no_permission') });
            }
        }

        const guildLocale = getNormalizedLocale(interaction.guild?.preferredLocale || 'en');
        const customMessage = interaction.options.getString('message');
        const header = customMessage
            ? `📣 <@${interaction.user.id}>: ${customMessage}\n\n`
            : `📣 <@${interaction.user.id}> — ${t(guildLocale, 'ping_default_header')}\n\n`;

        const chunks = chunkMentions(header, recipients, 2000);
        try {
            for (const chunk of chunks) {
                await interaction.channel.send({
                    content: chunk.content,
                    allowedMentions: { users: chunk.userIds }
                });
            }
        } catch (err) {
            console.error(`Failed to send /ping message in thread ${interaction.channelId}:`, err);
            return interaction.editReply({ content: t(userLocale, 'ping_no_permission') });
        }

        if (!isAdmin) {
            threadCooldowns.set(interaction.channelId, now + COOLDOWN_MS);
            const timer = setTimeout(() => {
                if (threadCooldowns.get(interaction.channelId) <= Date.now()) {
                    threadCooldowns.delete(interaction.channelId);
                }
            }, COOLDOWN_MS);
            if (timer.unref) timer.unref();
        }

        await interaction.editReply({ content: t(userLocale, 'ping_success', { count: recipients.length }) });
    }
};
