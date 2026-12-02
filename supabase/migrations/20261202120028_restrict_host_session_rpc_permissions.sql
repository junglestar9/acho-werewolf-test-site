-- Restrict host-session RPCs to trusted Edge Functions using the service role.
-- These SECURITY DEFINER functions must never be callable directly by browser roles.

revoke all on function public.ww_claim_host_session(uuid, text, text) from public;
revoke all on function public.ww_claim_host_session(uuid, text, text) from anon;
revoke all on function public.ww_claim_host_session(uuid, text, text) from authenticated;
grant execute on function public.ww_claim_host_session(uuid, text, text) to service_role;

revoke all on function public.ww_release_host_session(uuid, text) from public;
revoke all on function public.ww_release_host_session(uuid, text) from anon;
revoke all on function public.ww_release_host_session(uuid, text) from authenticated;
grant execute on function public.ww_release_host_session(uuid, text) to service_role;
