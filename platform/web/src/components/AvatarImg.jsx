// Avatar image that signs private `avatars` bucket refs at display time.
// External OAuth URLs and blob:/data: previews pass through untouched (see
// useAvatarSrc). Renders nothing while the signed URL loads or if the object
// cannot be signed, so callers can keep their initials placeholder alongside.
import { useAvatarSrc } from "../utils/privateMedia";

export default function AvatarImg({ stored, alt = "", className, ...rest }) {
  const src = useAvatarSrc(stored);
  if (!src) return null;
  return <img src={src} alt={alt} className={className} loading="lazy" decoding="async" {...rest} />;
}
