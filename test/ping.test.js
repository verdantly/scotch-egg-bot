const assert = require('assert');
const { GuildScheduledEventStatus, PermissionFlagsBits } = require('discord.js');
const storage = require('../storage.js');
const { findEventIdByThread, collectEventAttendees } = require('../services/threads.js');
const pingCommand = require('../commands/ping.js');

describe('Thread Attendee Ping (/ping)', () => {
    let originalDb;

    beforeEach(() => {
        originalDb = JSON.parse(JSON.stringify(storage.eventDb));
        Object.keys(storage.eventDb).forEach(k => delete storage.eventDb[k]);
        pingCommand.clearCooldowns();
    });

    afterEach(() => {
        Object.keys(storage.eventDb).forEach(k => delete storage.eventDb[k]);
        Object.assign(storage.eventDb, originalDb);
        pingCommand.clearCooldowns();
    });

    describe('findEventIdByThread()', () => {
        it('matches by threadId and messageId scoped by guildId', () => {
            storage.eventDb['evt_1'] = { guildId: 'g1', threadId: 'th_1', messageId: 'msg_1', users: {} };
            storage.eventDb['evt_2'] = { guildId: 'g2', threadId: 'th_2', messageId: 'msg_2', users: {} };

            assert.strictEqual(findEventIdByThread('th_1', 'g1'), 'evt_1');
            assert.strictEqual(findEventIdByThread('msg_1', 'g1'), 'evt_1');
            assert.strictEqual(findEventIdByThread('th_1', 'g2'), null);
            assert.strictEqual(findEventIdByThread('th_missing', 'g1'), null);
        });
    });

    describe('collectEventAttendees()', () => {
        it('merges eventDb users and native Interested subscribers, excluding bots and skippedUsers', async () => {
            const startTs = 1800000000000;
            const eventData = {
                users: { u1: true, u2: true, u_skipped: true },
                skippedUsers: { u_skipped: startTs }
            };
            const subs = new Map([
                ['u2', { user: { id: 'u2', bot: false } }],
                ['u3', { user: { id: 'u3', bot: false } }],
                ['bot1', { user: { id: 'bot1', bot: true } }]
            ]);
            const event = {
                scheduledStartTimestamp: startTs,
                fetchSubscribers: async () => subs
            };

            const { allIds, activeIds } = await collectEventAttendees(event, eventData);
            assert.ok(allIds.has('u1'));
            assert.ok(allIds.has('u2'));
            assert.ok(allIds.has('u3'));
            assert.ok(allIds.has('u_skipped'));
            assert.ok(!allIds.has('bot1'));

            assert.deepStrictEqual(activeIds.sort(), ['u1', 'u2', 'u3']);
        });

        it('degrades gracefully if fetchSubscribers rejects', async () => {
            const eventData = { users: { u1: true }, skippedUsers: {} };
            const event = {
                scheduledStartTimestamp: 1800000000000,
                fetchSubscribers: async () => { throw new Error('API error'); }
            };
            const { allIds, activeIds } = await collectEventAttendees(event, eventData);
            assert.deepStrictEqual(Array.from(allIds), ['u1']);
            assert.deepStrictEqual(activeIds, ['u1']);
        });
    });

    describe('chunkMentions()', () => {
        it('splits mentions into chunks under maxLen', () => {
            const ids = Array.from({ length: 10 }, (_, i) => `10000000000000000${i}`);
            const chunks = pingCommand.chunkMentions('Header:\n', ids, 80);
            assert.ok(chunks.length > 1);
            for (const c of chunks) {
                assert.ok(c.content.length <= 80);
                assert.ok(c.userIds.length > 0);
            }
            const flattened = chunks.flatMap(c => c.userIds);
            assert.deepStrictEqual(flattened, ids);
        });
    });

    describe('/ping execute()', () => {
        function createMockInteraction({
            userId = 'u1',
            isThread = true,
            channelId = 'th_1',
            guildId = 'g1',
            isAdmin = false,
            message = null,
            event = null,
            sendFn = async () => {}
        } = {}) {
            const replies = [];
            return {
                replies,
                user: { id: userId },
                locale: 'en-US',
                guildId,
                channelId,
                member: {
                    permissions: {
                        has: (perm) => isAdmin && perm === PermissionFlagsBits.ManageGuild
                    }
                },
                guild: {
                    preferredLocale: 'en-US',
                    members: { me: {} },
                    scheduledEvents: {
                        fetch: async () => event
                    }
                },
                channel: {
                    isThread: () => isThread,
                    permissionsFor: () => ({ has: () => true }),
                    send: sendFn
                },
                options: {
                    getString: (name) => (name === 'message' ? message : null)
                },
                deferReply: async () => {},
                editReply: async (payload) => { replies.push(payload); }
            };
        }

        it('rejects non-thread channels', async () => {
            const interaction = createMockInteraction({ isThread: false });
            await pingCommand.execute(interaction);
            assert.ok(interaction.replies[0].content.includes("active event's discussion thread"));
        });

        it('rejects unauthorized users who are not signed up, host, or admin', async () => {
            storage.eventDb['evt_1'] = { guildId: 'g1', threadId: 'th_1', users: { u1: true } };
            const event = {
                id: 'evt_1',
                creatorId: 'host1',
                status: GuildScheduledEventStatus.Scheduled,
                scheduledStartTimestamp: Date.now() + 86400000,
                fetchSubscribers: async () => new Map()
            };
            const interaction = createMockInteraction({ userId: 'stranger', event });
            await pingCommand.execute(interaction);
            assert.ok(interaction.replies[0].content.includes('Only users signed up'));
        });

        it('pings attendees safely with allowedMentions and enforces cooldown for non-admins', async () => {
            storage.eventDb['evt_1'] = { guildId: 'g1', threadId: 'th_1', users: { u1: true, u2: true } };
            const event = {
                id: 'evt_1',
                creatorId: 'host1',
                status: GuildScheduledEventStatus.Scheduled,
                scheduledStartTimestamp: Date.now() + 86400000,
                fetchSubscribers: async () => new Map([['u3', { user: { id: 'u3', bot: false } }]])
            };
            const sentPayloads = [];
            const interaction = createMockInteraction({
                userId: 'u1',
                message: 'Running 10m late! @everyone',
                event,
                sendFn: async (p) => { sentPayloads.push(p); }
            });

            await pingCommand.execute(interaction);
            assert.strictEqual(sentPayloads.length, 1);
            assert.ok(sentPayloads[0].content.includes('<@u2>'));
            assert.ok(sentPayloads[0].content.includes('<@u3>'));
            assert.deepStrictEqual(sentPayloads[0].allowedMentions.users.sort(), ['u2', 'u3']);

            // Second call should hit cooldown
            const interaction2 = createMockInteraction({
                userId: 'u1',
                event,
                sendFn: async (p) => { sentPayloads.push(p); }
            });
            await pingCommand.execute(interaction2);
            assert.strictEqual(sentPayloads.length, 1);
            assert.ok(interaction2.replies[0].content.includes('pinged recently'));

            // Admin bypasses cooldown
            const adminInteraction = createMockInteraction({
                userId: 'admin1',
                isAdmin: true,
                event,
                sendFn: async (p) => { sentPayloads.push(p); }
            });
            await pingCommand.execute(adminInteraction);
            assert.strictEqual(sentPayloads.length, 2);
        });
    });
});
