const { PermissionFlagsBits, GuildScheduledEventStatus } = require('discord.js');
const { getAnnouncementChannelId, getThreadPruneEnabled } = require('./config.js');
const { eventDb } = require('../storage.js');

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Checks if a thread is a bot-created discussion thread eligible for pruning.
 * @param {import('discord.js').ThreadChannel} thread 
 * @param {import('discord.js').Guild} guild 
 * @param {import('discord.js').TextChannel|import('discord.js').AnnouncementChannel} [channel]
 * @param {Set<string>} [trackedIds] - Optional precomputed Set of tracked thread/message/event IDs for O(1) lookup.
 * @returns {boolean}
 */
function isScotchEggDiscussionThread(thread, guild, channel = null, trackedIds = null) {
    if (!thread) return false;

    // 1. Explicitly tracked in eventDb (by threadId, messageId, or key)
    if (trackedIds) {
        if (trackedIds.has(thread.id)) return true;
    } else if (eventDb) {
        if (eventDb[thread.id]) return true;
        for (const data of Object.values(eventDb)) {
            if (data && (data.threadId === thread.id || data.messageId === thread.id)) {
                return true;
            }
        }
    }

    // 2. Verify thread ownership when bot ID and thread owner/creator are available
    const botId = guild?.client?.user?.id;
    const ownerId = thread.ownerId || thread.creatorId;
    if (botId && ownerId) {
        if (ownerId !== botId) {
            return false;
        }
        return true;
    }

    // 3. Fallback for partial thread objects without ownerId: only match Scotch Egg's discussion prefix
    const name = thread.name || '';
    if (name.startsWith('💬')) {
        return true;
    }

    return false;
}

/**
 * Prunes inactive bot-created discussion threads that are at least 30 days old in a specific channel.
 * @param {import('discord.js').TextChannel|import('discord.js').AnnouncementChannel} channel 
 * @param {import('discord.js').Guild} guild 
 * @returns {Promise<{count: number, permissionError: boolean}>}
 */
async function pruneChannelThreads(channel, guild) {
    if (!channel || !channel.threads) return { count: 0, permissionError: false };
    let deletedCount = 0;
    let permissionError = false;
    const now = Date.now();
    const processedThreadIds = new Set();

    // Check basic channel access permissions before querying threads
    const botMember = guild?.members?.me || (guild?.client?.user && guild?.members?.cache ? guild.members.cache.get(guild.client.user.id) : null);
    if (botMember && typeof channel.permissionsFor === 'function') {
        const perms = channel.permissionsFor(botMember);
        if (perms && (!perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.ReadMessageHistory))) {
            return { count: 0, permissionError: false };
        }
    }

    const candidateThreads = new Map();

    // 1. Fetch public archived threads via fetchArchived with cursor pagination
    try {
        let hasMore = true;
        let before = undefined;
        let pageCount = 0;

        while (hasMore && pageCount < 50) {
            pageCount++;
            const fetchOptions = { limit: 100 };
            if (before) {
                fetchOptions.before = before instanceof Date ? before.toISOString() : new Date(before).toISOString();
            }

            const archivedData = await channel.threads.fetchArchived(fetchOptions).catch(err => {
                if (err.code === 50001 || err.code === 50013 || err.status === 403) {
                    if (err.code === 50013) permissionError = true;
                } else {
                    console.error(`Error fetching public archived threads in channel ${channel.id}:`, err);
                }
                return null;
            });

            if (!archivedData || !archivedData.threads || archivedData.threads.size === 0) {
                break;
            }

            for (const [id, thread] of archivedData.threads) {
                candidateThreads.set(id, thread);
            }

            hasMore = archivedData.hasMore === true && archivedData.threads.size > 0;
            const lastThread = Array.from(archivedData.threads.values()).pop();
            if (lastThread) {
                before = lastThread.archivedAt || (lastThread.archiveTimestamp ? new Date(lastThread.archiveTimestamp) : null);
            }
            if (!before) break;
        }
    } catch (err) {
        if (err.code !== 50001 && err.code !== 50013 && err.status !== 403) {
            console.error(`Error in public archived thread pagination for channel ${channel.id}:`, err);
        }
    }

    // 2. Fetch active threads once (only fall back to channel.threads.fetch() if fetchActive is unavailable)
    let fetchedActiveSuccessfully = false;
    try {
        if (typeof channel.threads.fetchActive === 'function') {
            const activeData = await channel.threads.fetchActive().catch(() => null);
            if (activeData && activeData.threads) {
                fetchedActiveSuccessfully = true;
                for (const [id, thread] of activeData.threads) {
                    candidateThreads.set(id, thread);
                }
            }
        }
    } catch (err) {
        // Quietly handle access errors
    }

    if (!fetchedActiveSuccessfully) {
        try {
            if (typeof channel.threads.fetch === 'function') {
                const fetched = await channel.threads.fetch().catch(() => null);
                if (fetched && fetched.threads) {
                    for (const [id, thread] of fetched.threads) {
                        candidateThreads.set(id, thread);
                    }
                }
            }
        } catch (err) {
            // Quietly handle access errors
        }
    }

    // 3. Check thread cache on the channel and guild
    if (channel.threads && channel.threads.cache) {
        for (const [id, thread] of channel.threads.cache) {
            candidateThreads.set(id, thread);
        }
    }

    if (guild && guild.channels && guild.channels.cache) {
        for (const ch of guild.channels.cache.values()) {
            if (ch.isThread && ch.isThread() && (ch.parentId === channel.id || ch.parent?.id === channel.id)) {
                candidateThreads.set(ch.id, ch);
            }
        }
    }

    // Precompute O(1) lookup structures from eventDb once per channel prune
    const trackedIds = new Set();
    const threadToEventsMap = new Map();
    if (eventDb) {
        for (const [eventId, data] of Object.entries(eventDb)) {
            trackedIds.add(eventId);
            if (data) {
                if (data.threadId) trackedIds.add(data.threadId);
                if (data.messageId) trackedIds.add(data.messageId);
                for (const key of [eventId, data.threadId, data.messageId]) {
                    if (!key) continue;
                    let list = threadToEventsMap.get(key);
                    if (!list) {
                        list = [];
                        threadToEventsMap.set(key, list);
                    }
                    list.push({ eventId, data });
                }
            }
        }
    }

    // Process all collected candidate threads
    for (const [id, thread] of candidateThreads.entries()) {
        if (processedThreadIds.has(id)) continue;
        processedThreadIds.add(id);

        const createdTs = thread.createdTimestamp || Number((BigInt(id) >> 22n) + 1420070400000n);
        const age = now - createdTs;

        if (isScotchEggDiscussionThread(thread, guild, channel, trackedIds) && age >= THIRTY_DAYS_MS) {
            // Check if this thread belongs to an upcoming or active scheduled event in O(1)
            let isUpcomingOrActiveEvent = false;
            const matchedEvents = threadToEventsMap.get(id);
            if (matchedEvents) {
                for (const { eventId, data } of matchedEvents) {
                    const event = guild?.scheduledEvents?.cache?.get(eventId);
                    if (event) {
                        const isScheduledOrActive = event.status === GuildScheduledEventStatus?.Scheduled ||
                                                    event.status === GuildScheduledEventStatus?.Active ||
                                                    event.status === 1 ||
                                                    event.status === 2;
                        const isFuture = (event.scheduledStartTimestamp && event.scheduledStartTimestamp > now);
                        if (isScheduledOrActive || isFuture) {
                            isUpcomingOrActiveEvent = true;
                            break;
                        }
                    } else if (data.scheduledStartTimestamp && data.scheduledStartTimestamp > now) {
                        isUpcomingOrActiveEvent = true;
                        break;
                    }
                }
            }

            if (isUpcomingOrActiveEvent) {
                continue;
            }

            let isInactive = thread.archived === true;
            if (!isInactive) {
                const lastMsgTs = thread.lastMessageId 
                    ? Number((BigInt(thread.lastMessageId) >> 22n) + 1420070400000n) 
                    : createdTs;
                isInactive = (now - lastMsgTs) >= THIRTY_DAYS_MS;
            }

            if (isInactive) {
                try {
                    await thread.delete('Pruning inactive discussion thread older than 30 days');
                    deletedCount++;
                } catch (deleteErr) {
                    if (deleteErr.code === 50013 || deleteErr.code === 50001 || deleteErr.status === 403) {
                        console.warn(`[Thread Prune] Cannot delete thread "${thread.name}" (${id}): Missing "Manage Threads" permission.`);
                        permissionError = true;
                    } else {
                        console.error(`Failed to delete inactive thread ${id} (${thread.name}):`, deleteErr);
                    }
                }
            }
        }
    }

    return { count: deletedCount, permissionError };
}

/**
 * Prunes inactive bot-created discussion threads that are at least 30 days old across a guild's announcement channel(s).
 * @param {import('discord.js').Guild} guild 
 * @param {import('discord.js').TextChannel|import('discord.js').AnnouncementChannel} [customChannel] 
 * @returns {Promise<{count: number, permissionError: boolean, valueOf: () => number}>}
 */
async function pruneInactiveThreads(guild, customChannel = null) {
    const resultObj = {
        count: 0,
        permissionError: false,
        valueOf() { return this.count; },
        [Symbol.toPrimitive]() { return this.count; }
    };

    if (!guild) return resultObj;
    if (!getThreadPruneEnabled(guild.id)) return resultObj;

    const channelsToScan = new Set();

    if (customChannel) {
        channelsToScan.add(customChannel);
    }

    const channelIdsToResolve = new Set();
    const configuredChannelId = getAnnouncementChannelId(guild.id);
    if (configuredChannelId) {
        channelIdsToResolve.add(configuredChannelId);
    }

    if (eventDb) {
        for (const data of Object.values(eventDb)) {
            if (data && data.guildId === guild.id && data.channelId) {
                channelIdsToResolve.add(data.channelId);
            }
        }
    }

    for (const channelId of channelIdsToResolve) {
        const ch = (guild.channels && guild.channels.cache ? guild.channels.cache.get(channelId) : null) || 
                   (guild.channels && typeof guild.channels.fetch === 'function' ? await guild.channels.fetch(channelId).catch(() => null) : null);
        if (ch) channelsToScan.add(ch);
    }

    for (const ch of channelsToScan) {
        try {
            const res = await pruneChannelThreads(ch, guild);
            resultObj.count += res.count;
            if (res.permissionError) resultObj.permissionError = true;
        } catch (err) {
            if (err.code !== 50001 && err.code !== 50013 && err.status !== 403) {
                console.error(`Error pruning threads in channel ${ch.id}:`, err);
            }
        }
    }

    return resultObj;
}

/**
 * Finds the event ID associated with a discussion thread ID.
 * @param {string} threadId
 * @param {string|null} [guildId=null]
 * @returns {string|null}
 */
function findEventIdByThread(threadId, guildId = null) {
    if (!threadId || !eventDb) return null;
    for (const [eventId, data] of Object.entries(eventDb)) {
        if (!data) continue;
        if (guildId && data.guildId && data.guildId !== guildId) continue;
        if (data.threadId === threadId || data.messageId === threadId) {
            return eventId;
        }
    }
    return null;
}

/**
 * Collects signed-up attendees for a scheduled event by merging Scotch Egg opted-in users
 * with Discord's native Interested subscribers (paginated, up to 500).
 * @param {import('discord.js').GuildScheduledEvent} event
 * @param {object|null} [eventData=null]
 * @returns {Promise<{allIds: Set<string>, activeIds: string[]}>}
 */
async function collectEventAttendees(event, eventData = null) {
    const allIds = new Set();

    // 1. Add Scotch Egg opted-in users
    if (eventData && eventData.users) {
        for (const id of Object.keys(eventData.users)) {
            if (eventData.users[id]) {
                allIds.add(id);
            }
        }
    }

    // 2. Add Discord native Interested subscribers (paginated, max 5 pages / 500 users)
    if (event && typeof event.fetchSubscribers === 'function') {
        let after = undefined;
        for (let page = 0; page < 5; page++) {
            const options = { limit: 100 };
            if (after) options.after = after;

            const subscribers = await event.fetchSubscribers(options).catch(() => null);
            if (!subscribers || subscribers.size === 0) break;

            let lastUserId = null;
            for (const subscriber of subscribers.values()) {
                const user = subscriber?.user || subscriber;
                if (!user || !user.id) continue;
                lastUserId = user.id;
                if (!user.bot) {
                    allIds.add(user.id);
                }
            }

            if (subscribers.size < 100 || !lastUserId) break;
            after = lastUserId;
        }
    }

    const skippedUsers = (eventData && eventData.skippedUsers) ? eventData.skippedUsers : {};
    const startTs = event ? event.scheduledStartTimestamp : null;
    const activeIds = Array.from(allIds).filter(id => !(startTs && skippedUsers[id] === startTs));

    return { allIds, activeIds };
}

module.exports = {
    pruneInactiveThreads,
    pruneChannelThreads,
    isScotchEggDiscussionThread,
    findEventIdByThread,
    collectEventAttendees,
    THIRTY_DAYS_MS
};
