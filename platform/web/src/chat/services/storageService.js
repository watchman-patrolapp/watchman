// src/chat/services/storageService.js
import { supabase } from '../../supabase/client';
import { validateFile } from '../utils/security';
import { chatMediaObjectPath } from '../../utils/privateMediaPath';
import { getWorkingOrganizationId } from '../../utils/organizationScopeCore';

function requireOrgId(orgId) {
  const org = orgId || getWorkingOrganizationId();
  if (!org) {
    throw new Error('Select a neighbourhood before sending chat media.');
  }
  return org;
}

class StorageService {
  /**
   * Upload a chat image to `<org_id>/images/<file>` in the chat-media
   * bucket. Returns the canonical object path as `url`/`path`:
   * that path is what gets stored on chat_messages.media_url, and display
   * components sign it at render time (see utils/privateMedia.js).
   */
  async uploadImage(file, orgId) {
    const validation = validateFile(file);
    if (!validation.valid) throw new Error(validation.error);

    const fileName = `img-${Date.now()}-${Math.random().toString(36).substr(2, 9)}.jpg`;
    const path = chatMediaObjectPath(requireOrgId(orgId), 'images', fileName);
    if (!path) throw new Error('Invalid neighbourhood for chat image upload.');

    const { error: uploadError } = await supabase.storage
      .from('chat-media')
      .upload(path, file, {
        contentType: 'image/jpeg',
        cacheControl: '3600',
      });

    if (uploadError) throw uploadError;

    return { url: path, path };
  }

  async uploadVoice(blob, duration, orgId) {
    // Determine file extension and MIME type based on blob type
    let extension = 'webm';
    let contentType = 'audio/webm';

    if (blob.type === 'audio/mp4' || blob.type.includes('mp4')) {
      extension = 'mp4';
      contentType = 'audio/mp4';
    } else if (blob.type.includes('webm')) {
      extension = 'webm';
      contentType = 'audio/webm';
    } else if (blob.type.includes('ogg')) {
      extension = 'ogg';
      contentType = 'audio/ogg';
    } else if (blob.type.includes('wav')) {
      extension = 'wav';
      contentType = 'audio/wav';
    }

    const fileName = `voice-${Date.now()}-${Math.random().toString(36).substr(2, 9)}.${extension}`;
    const path = chatMediaObjectPath(requireOrgId(orgId), 'voice', fileName);
    if (!path) throw new Error('Invalid neighbourhood for voice upload.');

    const { error: uploadError } = await supabase.storage
      .from('chat-media')
      .upload(path, blob, {
        contentType: contentType,
      });

    if (uploadError) throw uploadError;

    return { url: path, path, duration };
  }
}

export const storageService = new StorageService();
