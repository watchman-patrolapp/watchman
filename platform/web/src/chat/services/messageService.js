// src/chat/services/messageService.js
import { supabase } from '../../supabase/client';
import { APP_CONFIG, MessageType } from '../utils/constants';
import { sanitizeInput } from '../utils/security';
import {
  applyWorkingOrganizationScope,
  getWorkingOrganizationId,
  getWorkingOrganizationIncludeUnscoped,
  messageBelongsToWorkingOrganization,
} from '../../utils/organizationScope';
import { messageMatchesChannel } from '../utils/chatChannels';
import { subscribeChatMessages } from '../realtime/chatRealtimeClient';
import { fetchInChunks } from '../../utils/fetchInChunks';

/** Duplicate read row (PK message_id, user_id) — not a failure. */
function isChatReadDuplicateError(error) {
  if (!error) return false;
  if (String(error.code) === '23505') return true;
  const blob = `${error.message || ''} ${error.details || ''}`.toLowerCase();
  return blob.includes('duplicate') || blob.includes('unique constraint');
}

function isUniqueViolation(error) {
  if (!error) return false;
  if (String(error.code) === '23505') return true;
  const blob = `${error.message || ''} ${error.details || ''}`.toLowerCase();
  return blob.includes('duplicate') || blob.includes('unique constraint');
}

function isMissingVisibilityColumn(error) {
  if (!error) return false;
  if (String(error.code) === '42501') return false;
  const blob = `${error.code || ''} ${error.message || ''} ${error.details || ''} ${error.hint || ''}`.toLowerCase();
  if (blob.includes('row-level security')) return false;
  return (
    String(error.code) === '42703' ||
    blob.includes('schema cache') ||
    (blob.includes('visibility') &&
      (blob.includes('does not exist') || blob.includes('could not find') || blob.includes('schema cache')))
  );
}

function isMissingClientMessageIdColumn(error) {
  if (!error) return false;
  if (String(error.code) === '42501') return false;
  const blob = `${error.code || ''} ${error.message || ''} ${error.details || ''} ${error.hint || ''}`.toLowerCase();
  if (blob.includes('row-level security')) return false;
  return (
    String(error.code) === '42703' ||
    blob.includes('schema cache') ||
    (blob.includes('client_message_id') &&
      (blob.includes('does not exist') || blob.includes('could not find') || blob.includes('schema cache')))
  );
}

/** Refuse null-org inserts — ops RLS can otherwise expose messages across neighbourhoods. */
function requireOrganizationId() {
  const id = getWorkingOrganizationId();
  if (!id) {
    throw new Error('Select a neighbourhood before sending chat messages.');
  }
  return id;
}

async function fetchExistingByClientMessageId(senderId, clientMessageId) {
  if (!senderId || !clientMessageId) return null;
  const { data, error } = await supabase
    .from('chat_messages')
    .select('*')
    .eq('sender_id', senderId)
    .eq('client_message_id', clientMessageId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/**
 * Insert chat row. Retries without optional columns when schema lags.
 * On unique(sender_id, client_message_id), returns the existing row (idempotent retry).
 */
async function insertChatMessage(row) {
  let attempt = { ...row };
  let { data, error } = await supabase.from('chat_messages').insert(attempt).select().single();

  if (error && attempt.client_message_id && isMissingClientMessageIdColumn(error)) {
    delete attempt.client_message_id;
    ({ data, error } = await supabase.from('chat_messages').insert(attempt).select().single());
  }
  if (error && attempt.visibility && isMissingVisibilityColumn(error)) {
    delete attempt.visibility;
    ({ data, error } = await supabase.from('chat_messages').insert(attempt).select().single());
  }

  if (error && row.client_message_id && isUniqueViolation(error)) {
    const existing = await fetchExistingByClientMessageId(row.sender_id, row.client_message_id);
    if (existing) return existing;
  }

  if (error) throw error;
  return data;
}

class MessageService {
  constructor() {
    this.reactionChannel = null;
    this.reactionSubscribers = new Map();
  }

  // Ensure we have a valid session before making requests
  async #ensureSession() {
    let { data: { session }, error } = await supabase.auth.getSession();
    if (error) throw error;
    if (session) return session;

    // If no session, try to refresh (this may happen if the token expired)
    const { data: { session: refreshed }, error: refreshError } = await supabase.auth.refreshSession();
    if (refreshError) throw refreshError;
    if (!refreshed) throw new Error('No active session');
    return refreshed;
  }

  subscribe(callback) {
    return subscribeChatMessages((message) => {
      if (!messageBelongsToWorkingOrganization(message)) return;
      try {
        callback(message);
      } catch (e) {
        console.error(e);
      }
    }, {
      getScope: () => ({
        organizationId: getWorkingOrganizationId(),
        includeUnscoped: getWorkingOrganizationIncludeUnscoped(),
      }),
    });
  }

  subscribeReactions(callback) {
    const id = crypto.randomUUID();
    this.reactionSubscribers.set(id, callback);

    if (!this.reactionChannel) {
      this.reactionChannel = supabase
        .channel('emergency-chat-reactions')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'chat_message_reactions' },
          (payload) => {
            this.reactionSubscribers.forEach((cb) => {
              try {
                cb(payload);
              } catch (e) {
                console.error(e);
              }
            });
          }
        )
        .subscribe();
    }

    return () => {
      this.reactionSubscribers.delete(id);
      if (this.reactionSubscribers.size === 0) {
        supabase.removeChannel(this.reactionChannel);
        this.reactionChannel = null;
      }
    };
  }

  async fetchMessages(limit = APP_CONFIG.MAX_MESSAGES, visibility = null) {
    const build = (filterVisibility) => {
      let query = applyWorkingOrganizationScope(
        supabase.from('chat_messages').select('*')
      )
        .gt('expires_at', new Date().toISOString())
        // Newest first so limit keeps recent traffic; reverse for UI ascending order.
        .order('created_at', { ascending: false })
        .limit(limit);
      if (filterVisibility) query = query.eq('visibility', filterVisibility);
      return query;
    };

    let { data, error } = await build(visibility);
    if (error && visibility && isMissingVisibilityColumn(error)) {
      ({ data, error } = await build(null));
      if (!error) {
        return (data || [])
          .filter((row) => messageMatchesChannel(row, visibility))
          .slice()
          .reverse();
      }
    }
    if (error) throw error;
    return (data || []).slice().reverse();
  }

  async fetchReactions(messageIds = []) {
    if (!messageIds.length) return [];
    return fetchInChunks(messageIds, (chunk) =>
      supabase
        .from('chat_message_reactions')
        .select('message_id, user_id, reaction')
        .in('message_id', chunk)
    );
  }

  async sendText({
    text,
    senderId,
    senderName,
    senderAvatar,
    isCritical,
    replyToMessageId = null,
    replyPreviewText = null,
    visibility = null,
    clientMessageId = null,
  }) {
    await this.#ensureSession();

    return insertChatMessage({
      sender_id: senderId,
      sender_name: sanitizeInput(senderName),
      sender_avatar: senderAvatar,
      text: sanitizeInput(text),
      type: MessageType.TEXT,
      is_critical: isCritical,
      reply_to_message_id: replyToMessageId,
      reply_preview_text: replyPreviewText ? sanitizeInput(replyPreviewText).slice(0, 180) : null,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      organization_id: requireOrganizationId(),
      ...(visibility ? { visibility } : {}),
      ...(clientMessageId ? { client_message_id: String(clientMessageId) } : {}),
    });
  }

  async sendImage({
    fileUrl,
    senderId,
    senderName,
    senderAvatar,
    width,
    height,
    replyToMessageId = null,
    replyPreviewText = null,
    visibility = null,
    clientMessageId = null,
  }) {
    await this.#ensureSession();

    return insertChatMessage({
      sender_id: senderId,
      sender_name: sanitizeInput(senderName),
      sender_avatar: senderAvatar,
      type: MessageType.IMAGE,
      media_url: fileUrl,
      media_width: width,
      media_height: height,
      text: '',
      is_critical: false,
      reply_to_message_id: replyToMessageId,
      reply_preview_text: replyPreviewText ? sanitizeInput(replyPreviewText).slice(0, 180) : null,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      organization_id: requireOrganizationId(),
      ...(visibility ? { visibility } : {}),
      ...(clientMessageId ? { client_message_id: String(clientMessageId) } : {}),
    });
  }

  async sendVoice({
    fileUrl,
    duration,
    senderId,
    senderName,
    senderAvatar,
    replyToMessageId = null,
    replyPreviewText = null,
    visibility = null,
    clientMessageId = null,
  }) {
    await this.#ensureSession();

    return insertChatMessage({
      sender_id: senderId,
      sender_name: sanitizeInput(senderName),
      sender_avatar: senderAvatar,
      type: MessageType.VOICE,
      media_url: fileUrl,
      duration,
      text: '',
      is_critical: false,
      reply_to_message_id: replyToMessageId,
      reply_preview_text: replyPreviewText ? sanitizeInput(replyPreviewText).slice(0, 180) : null,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      organization_id: requireOrganizationId(),
      ...(visibility ? { visibility } : {}),
      ...(clientMessageId ? { client_message_id: String(clientMessageId) } : {}),
    });
  }

  async sendLocation({
    lat,
    lng,
    address,
    text,
    senderId,
    senderName,
    senderAvatar,
    isCritical = false,
    replyToMessageId = null,
    replyPreviewText = null,
    visibility = null,
    clientMessageId = null,
  }) {
    await this.#ensureSession();

    const latNum = Number(lat);
    const lngNum = Number(lng);
    if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) {
      throw new Error('Invalid coordinates');
    }

    return insertChatMessage({
      sender_id: senderId,
      sender_name: sanitizeInput(senderName),
      sender_avatar: senderAvatar,
      type: MessageType.LOCATION,
      location_lat: latNum,
      location_lng: lngNum,
      location_address: address ? sanitizeInput(address) : null,
      text: text ? sanitizeInput(text) : '',
      is_critical: isCritical,
      reply_to_message_id: replyToMessageId,
      reply_preview_text: replyPreviewText ? sanitizeInput(replyPreviewText).slice(0, 180) : null,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      organization_id: requireOrganizationId(),
      ...(visibility ? { visibility } : {}),
      ...(clientMessageId ? { client_message_id: String(clientMessageId) } : {}),
    });
  }

  /**
   * Post a queued resident SOS into patrol chat via the SECURITY DEFINER RPC
   * (Batch 8 F26). Requires an active SOS alert for the caller; falls back to
   * a direct insert only when the RPC is not deployed yet.
   */
  async postSosPatrolChat({
    text,
    senderId,
    senderName,
    senderAvatar,
    incidentId = null,
    organizationId = null,
    type = 'text',
    locationLat = null,
    locationLng = null,
    locationAddress = null,
    clientMessageId = null,
  }) {
    await this.#ensureSession();
    const orgId = organizationId || requireOrganizationId();
    const { error } = await supabase.rpc('post_sos_chat_message', {
      p_incident_id: incidentId || null,
      p_organization_id: orgId,
      p_text: sanitizeInput(text || ''),
      p_sender_name: senderName ? sanitizeInput(senderName) : null,
      p_sender_avatar: senderAvatar || null,
      p_type: type === 'location' ? 'location' : 'text',
      p_location_lat: locationLat ?? null,
      p_location_lng: locationLng ?? null,
      p_location_address: locationAddress ? sanitizeInput(locationAddress) : null,
      p_client_message_id: clientMessageId ? String(clientMessageId) : null,
    });
    if (!error) return { ok: true };
    const blob = `${error.code || ''} ${error.message || ''}`.toLowerCase();
    const rpcMissing =
      error.status === 404 ||
      String(error.code) === 'PGRST202' ||
      String(error.code) === '42883' ||
      blob.includes('could not find the function');
    if (!rpcMissing) throw error;
    // Pre-migration fallback (RPC not deployed yet): direct patrol insert.
    await insertChatMessage({
      sender_id: senderId,
      sender_name: sanitizeInput(senderName || ''),
      sender_avatar: senderAvatar || null,
      text: sanitizeInput(text || ''),
      type: type === 'location' ? MessageType.LOCATION : MessageType.TEXT,
      is_critical: true,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      organization_id: orgId,
      visibility: 'patrol',
      ...(locationLat != null && locationLng != null
        ? { location_lat: locationLat, location_lng: locationLng, location_address: locationAddress || '' }
        : {}),
      ...(clientMessageId ? { client_message_id: String(clientMessageId) } : {}),
    });
    return { ok: true };
  }

  /** Record that the current user viewed another member's critical message. */
  async markCriticalRead(messageId) {
    const session = await this.#ensureSession();
    if (!session?.user?.id || !messageId) return;

    // Prefer ignore-duplicates so PostgREST does not return 409 when the row already exists
    // (e.g. React Strict Mode, IntersectionObserver, or revisiting the same critical message).
    const { error } = await supabase.from('chat_message_reads').upsert(
      {
        message_id: messageId,
        user_id: session.user.id,
      },
      { onConflict: 'message_id,user_id', ignoreDuplicates: true }
    );
    if (error && !isChatReadDuplicateError(error)) {
      console.warn('markCriticalRead:', error.message || error);
    }
  }

  async addReaction({ messageId, reaction, userId }) {
    await this.#ensureSession();
    const { error } = await supabase.from('chat_message_reactions').insert({
      message_id: messageId,
      user_id: userId,
      reaction,
    });
    if (error && String(error.code) !== '23505') throw error;
  }

  async removeReaction({ messageId, reaction, userId }) {
    await this.#ensureSession();
    const { error } = await supabase
      .from('chat_message_reactions')
      .delete()
      .eq('message_id', messageId)
      .eq('user_id', userId)
      .eq('reaction', reaction);
    if (error) throw error;
  }
}

export const messageService = new MessageService();