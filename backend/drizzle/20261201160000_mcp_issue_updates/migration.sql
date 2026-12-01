CREATE TABLE IF NOT EXISTS public.mcp_issue_updates (
    grant_id varchar(128) NOT NULL REFERENCES public.mcp_grants(grant_id) ON DELETE CASCADE,
    request_id uuid NOT NULL,
    user_id uuid NOT NULL,
    issue_id uuid NOT NULL REFERENCES public.issues(id) ON DELETE CASCADE,
    previous_status text NOT NULL,
    resulting_status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (grant_id, request_id)
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.mcp_update_issue_status(
    p_grant text, p_user uuid, p_team uuid, p_issue uuid, p_expected text, p_status text, p_request uuid
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    current_status text;
    prior public.mcp_issue_updates%ROWTYPE;
BEGIN
    IF p_expected IS NULL OR p_status IS NULL OR p_request IS NULL OR
       p_status NOT IN ('unresolved','resolved','ignored','ongoing') OR
       p_expected NOT IN ('unresolved','resolved','ignored','ongoing') THEN RETURN 'invalid'; END IF;
    -- Locks serialize updates on this issue and retain authorization until commit.
    SELECT i.status INTO current_status
    FROM public.issues i JOIN public.projects p ON p.id = i.project_id
    JOIN public.teams t ON t.id = p.team_id
    JOIN public.team_members m ON m.team_id = t.id AND m.user_id = p_user
    JOIN public.mcp_grants g ON g.team_id = t.id AND g.user_id = m.user_id
    WHERE i.id = p_issue AND t.id = p_team AND g.grant_id = p_grant AND t.mcp_enabled
      AND g.revoked_at IS NULL AND p.deleted_at IS NULL AND p.id = ANY(g.project_ids)
      AND 'issues:write' = ANY(g.scopes)
    FOR SHARE OF p,t,m,g FOR UPDATE OF i;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_grant || p_request::text, 0));
    SELECT * INTO prior FROM public.mcp_issue_updates WHERE grant_id = p_grant AND request_id = p_request;
    IF FOUND THEN
        IF prior.issue_id = p_issue AND prior.previous_status = p_expected AND prior.resulting_status = p_status THEN RETURN 'replayed'; END IF;
        RETURN 'conflict';
    END IF;
    IF current_status <> p_expected THEN RETURN 'conflict'; END IF;
    IF current_status <> p_status THEN
        UPDATE public.issues SET status = p_status, updated_at = now() WHERE id = p_issue;
    END IF;
    INSERT INTO public.mcp_issue_updates(grant_id,request_id,user_id,issue_id,previous_status,resulting_status)
    VALUES(p_grant,p_request,p_user,p_issue,p_expected,p_status);
    RETURN 'applied';
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.mcp_update_issue_status(text,uuid,uuid,uuid,text,text,uuid) FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rejourney_mcp') THEN
        REVOKE UPDATE ON public.mcp_grants FROM rejourney_mcp;
        GRANT UPDATE (last_used_at) ON public.mcp_grants TO rejourney_mcp;
        GRANT EXECUTE ON FUNCTION public.mcp_update_issue_status(text,uuid,uuid,uuid,text,text,uuid) TO rejourney_mcp;
    END IF;
END $$;
