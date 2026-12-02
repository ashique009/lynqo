const STATUS_PRIORITY = { sending: 1, failed: 2, sent: 3, delivered: 4, seen: 5 };

export const mergeMessages = (existingMessages = [], incomingMessages = []) => {
  const mergedMap = new Map();
  const clientMsgIdToKey = new Map();

  const getKey = (m) => {
    if (m.client_message_id) return `cli_${m.client_message_id}`;
    if (m.id && !String(m.id).startsWith('temp-')) return `id_${m.id}`;
    return `temp_${m.id || Math.random()}`;
  };

  const mergeTwo = (base, incoming) => {
    const s1 = base.status;
    const s2 = incoming.status;
    const p1 = STATUS_PRIORITY[s1] || 0;
    const p2 = STATUS_PRIORITY[s2] || 0;
    const bestStatus = p1 >= p2 ? s1 : s2;

    const bestId = incoming.id && !String(incoming.id).startsWith('temp-')
      ? incoming.id
      : base.id;

    const clientMsgId = incoming.client_message_id || base.client_message_id;

    return {
      ...base,
      ...incoming,
      id: bestId,
      client_message_id: clientMsgId,
      status: bestStatus,
      is_read: base.is_read || incoming.is_read || bestStatus === 'seen',
      reply_to_id: incoming.reply_to_id !== undefined ? incoming.reply_to_id : (base.reply_to_id || null),
      reply_to_details: incoming.reply_to_details || base.reply_to_details || null,
    };
  };

  for (const msg of existingMessages) {
    const key = getKey(msg);
    mergedMap.set(key, msg);
    if (msg.client_message_id) {
      clientMsgIdToKey.set(msg.client_message_id, key);
    }
  }

  for (const inc of incomingMessages) {
    let existingKey = null;

    if (inc.client_message_id && clientMsgIdToKey.has(inc.client_message_id)) {
      existingKey = clientMsgIdToKey.get(inc.client_message_id);
    } else if (inc.id && !String(inc.id).startsWith('temp-')) {
      const idKey = `id_${inc.id}`;
      if (mergedMap.has(idKey)) {
        existingKey = idKey;
      } else {
        for (const [k, v] of mergedMap.entries()) {
          if (v.client_message_id && inc.client_message_id && v.client_message_id === inc.client_message_id) {
            existingKey = k;
            break;
          }
          if (v.id && String(v.id) === String(inc.id)) {
            existingKey = k;
            break;
          }
        }
      }
    }

    if (existingKey) {
      const base = mergedMap.get(existingKey);
      const updated = mergeTwo(base, inc);
      mergedMap.delete(existingKey);
      const newKey = getKey(updated);
      mergedMap.set(newKey, updated);
      if (updated.client_message_id) {
        clientMsgIdToKey.set(updated.client_message_id, newKey);
      }
    } else {
      const key = getKey(inc);
      mergedMap.set(key, inc);
      if (inc.client_message_id) {
        clientMsgIdToKey.set(inc.client_message_id, key);
      }
    }
  }

  return Array.from(mergedMap.values()).sort((a, b) => {
    const timeA = new Date(a.created_at).getTime() || 0;
    const timeB = new Date(b.created_at).getTime() || 0;
    if (timeA !== timeB) return timeA - timeB;

    const idA = Number(a.id);
    const idB = Number(b.id);
    const hasRealA = !isNaN(idA) && !String(a.id).startsWith('temp-');
    const hasRealB = !isNaN(idB) && !String(b.id).startsWith('temp-');
    if (hasRealA && hasRealB) return idA - idB;
    if (hasRealA && !hasRealB) return -1;
    if (!hasRealA && hasRealB) return 1;

    return String(a.client_message_id || a.id).localeCompare(String(b.client_message_id || b.id));
  });
};

export const MESSAGE_RETENTION_MS = 48 * 60 * 60 * 1000;

export const filterUnexpiredMessages = (messages = [], nowMs = Date.now()) => {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const cutoff = nowMs - MESSAGE_RETENTION_MS;
  return messages.filter((m) => {
    if (!m) return false;
    if (String(m.id || '').startsWith('temp-') || m.status === 'sending' || m.status === 'failed') {
      return true;
    }
    if (!m.created_at) return true;
    const ts = Date.parse(m.created_at);
    if (Number.isNaN(ts)) return true;
    return ts > cutoff;
  });
};

export const markIncomingMessagesRead = (messages = [], currentProfileId = null) => {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  let changed = false;
  const updated = messages.map((m) => {
    const isIncoming = currentProfileId
      ? m.sender_profile_id !== currentProfileId
      : false;
    if (isIncoming && (!m.is_read || m.status !== 'seen')) {
      changed = true;
      return { ...m, is_read: true, status: 'seen' };
    }
    return m;
  });
  return changed ? updated : messages;
};

export const resolveInitialUnreadInfo = ({ msgRes, combinedMsgs = [], currentProfileId = null }) => {
  const hasBackendMetadata = msgRes && typeof msgRes.unread_count === 'number';
  if (hasBackendMetadata) {
    if (msgRes.unread_count === 0) {
      return {
        firstUnreadId: null,
        unreadCount: 0,
        reconciledMsgs: markIncomingMessagesRead(combinedMsgs, currentProfileId),
      };
    }
    return {
      firstUnreadId: msgRes.first_unread_id || null,
      unreadCount: msgRes.unread_count,
      reconciledMsgs: combinedMsgs,
    };
  }

  // Fallback only when backend metadata is absent (e.g. legacy mock/offline)
  const firstLocalUnread = combinedMsgs.find(
    (m) => m.sender_profile_id !== currentProfileId && m.status !== 'seen' && !m.is_read
  );
  if (!firstLocalUnread) {
    return { firstUnreadId: null, unreadCount: 0, reconciledMsgs: combinedMsgs };
  }
  const unreadCount = combinedMsgs.filter(
    (m) => m.sender_profile_id !== currentProfileId && m.status !== 'seen' && !m.is_read
  ).length;
  return {
    firstUnreadId: firstLocalUnread.id,
    unreadCount,
    reconciledMsgs: combinedMsgs,
  };
};
