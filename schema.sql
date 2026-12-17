-- ============================================================
-- FRESH HANDS · ERP en la nube · Esquema de base de datos
-- Pegar entero en Supabase > SQL Editor > New query > Run.
-- Se puede correr más de una vez sin romper nada.
-- ============================================================

-- Miembros habilitados (lista de emails que pueden entrar)
create table if not exists public.fh_miembros (
  email            text primary key,
  nombre           text not null default '',
  rol              text not null default 'socio' check (rol in ('admin','socio')),
  lista_default    text,
  deposito_default text,
  activo           boolean not null default true,
  creado_en        timestamptz not null default now()
);

-- Todos los datos del sistema: una fila por registro (cliente, pedido, stock...)
create table if not exists public.fh_registros (
  coleccion       text not null,
  id              text not null,
  data            jsonb not null,
  creado_en       timestamptz not null default now(),
  actualizado_en  timestamptz not null default now(),
  actualizado_por text,
  primary key (coleccion, id)
);

-- ── Funciones de permisos ──
create or replace function public.fh_email() returns text
language sql stable as $$
  select lower(coalesce(auth.jwt() ->> 'email', ''))
$$;

create or replace function public.fh_es_miembro() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from fh_miembros where email = fh_email() and activo)
$$;

create or replace function public.fh_es_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from fh_miembros where email = fh_email() and activo and rol = 'admin')
$$;

-- ── Seguridad por fila ──
alter table public.fh_miembros  enable row level security;
alter table public.fh_registros enable row level security;

drop policy if exists fh_miembros_ver    on public.fh_miembros;
drop policy if exists fh_miembros_alta   on public.fh_miembros;
drop policy if exists fh_miembros_cambio on public.fh_miembros;
drop policy if exists fh_miembros_baja   on public.fh_miembros;
create policy fh_miembros_ver    on public.fh_miembros for select to authenticated using (public.fh_es_miembro());
create policy fh_miembros_alta   on public.fh_miembros for insert to authenticated with check (public.fh_es_admin());
create policy fh_miembros_cambio on public.fh_miembros for update to authenticated using (public.fh_es_admin()) with check (public.fh_es_admin());
create policy fh_miembros_baja   on public.fh_miembros for delete to authenticated using (public.fh_es_admin());

drop policy if exists fh_registros_ver    on public.fh_registros;
drop policy if exists fh_registros_alta   on public.fh_registros;
drop policy if exists fh_registros_cambio on public.fh_registros;
drop policy if exists fh_registros_baja   on public.fh_registros;
create policy fh_registros_ver    on public.fh_registros for select to authenticated using (public.fh_es_miembro());
create policy fh_registros_alta   on public.fh_registros for insert to authenticated with check (public.fh_es_miembro());
create policy fh_registros_cambio on public.fh_registros for update to authenticated using (public.fh_es_miembro()) with check (public.fh_es_miembro());
create policy fh_registros_baja   on public.fh_registros for delete to authenticated using (public.fh_es_miembro());

revoke all on public.fh_miembros, public.fh_registros from anon;
grant select, insert, update, delete on public.fh_miembros, public.fh_registros to authenticated;

-- ── Perfil propio (funciona aunque todavía no estés habilitado) ──
create or replace function public.fh_mi_perfil() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select to_jsonb(m) from fh_miembros m where m.email = fh_email()),
    'null'::jsonb)
$$;

create or replace function public.fh_hay_miembros() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from fh_miembros)
$$;

-- El primer usuario que entra a una base vacía queda como administrador
create or replace function public.fh_reclamar_admin(p_nombre text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_email text := fh_email();
begin
  if v_email = '' then raise exception 'Tenés que iniciar sesión'; end if;
  lock table fh_miembros in exclusive mode;
  if exists (select 1 from fh_miembros) then
    raise exception 'La base ya tiene administrador';
  end if;
  insert into fh_miembros (email, nombre, rol) values (v_email, coalesce(nullif(trim(p_nombre), ''), v_email), 'admin');
  return fh_mi_perfil();
end $$;

create or replace function public.fh_actualizar_mi_perfil(p_nombre text, p_lista text, p_deposito text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update fh_miembros set nombre = coalesce(nullif(trim(p_nombre), ''), nombre),
                         lista_default = p_lista, deposito_default = p_deposito
   where email = fh_email() and activo;
  return fh_mi_perfil();
end $$;

-- ── Guardado en lote (una transacción) ──
-- p = { upserts:[{c,id,data}], deletes:[{c,id}], stock:[{id,delta,data}], docs:[{id,patch,max_keys}] }
create or replace function public.fh_aplicar(p jsonb) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  r jsonb; k text; v_actual jsonb; v_nuevo jsonb; v_res jsonb := '[]'::jsonb;
  v_num bigint; v_pref text;
  v_email text := fh_email();
begin
  if not fh_es_miembro() then raise exception 'Usuario no habilitado'; end if;

  for r in select * from jsonb_array_elements(coalesce(p->'upserts','[]'::jsonb)) loop
    v_nuevo := r->'data';
    -- Documento nuevo con número: si otro ya tomó ese número (dos personas a la vez), le toca el siguiente libre
    if r->>'c' in ('cotizaciones','pedidos','entregas','cobranzas') and coalesce(v_nuevo->>'numero','') <> ''
       and not exists (select 1 from fh_registros where coleccion = r->>'c' and id = r->>'id') then
      perform pg_advisory_xact_lock(hashtext('fh_numero_' || (r->>'c')));
      if exists (select 1 from fh_registros where coleccion = r->>'c' and data->>'numero' = v_nuevo->>'numero') then
        select coalesce(max(nullif(regexp_replace(data->>'numero', '\D', '', 'g'), '')::bigint), 0) + 1 into v_num
          from fh_registros where coleccion = r->>'c';
        v_pref := coalesce(substring(v_nuevo->>'numero' from '^\D*'), '');
        v_nuevo := jsonb_set(v_nuevo, '{numero}', to_jsonb(v_pref || lpad(v_num::text, greatest(4, length(v_num::text)), '0')));
        v_res := v_res || jsonb_build_array(jsonb_build_object('c', r->>'c', 'id', r->>'id', 'data', v_nuevo));
      end if;
    end if;
    insert into fh_registros (coleccion, id, data, actualizado_por)
    values (r->>'c', r->>'id', v_nuevo, v_email)
    on conflict (coleccion, id) do update
      set data = excluded.data, actualizado_en = now(), actualizado_por = v_email;
  end loop;

  for r in select * from jsonb_array_elements(coalesce(p->'deletes','[]'::jsonb)) loop
    delete from fh_registros where coleccion = r->>'c' and id = r->>'id';
  end loop;

  -- Stock: se aplica la diferencia, así dos personas moviendo stock a la vez no se pisan
  for r in select * from jsonb_array_elements(coalesce(p->'stock','[]'::jsonb)) loop
    select data into v_actual from fh_registros where coleccion = 'stock' and id = r->>'id' for update;
    if v_actual is null then
      v_nuevo := jsonb_set(r->'data', '{cantidad}', to_jsonb(coalesce((r->>'delta')::numeric, 0)));
      insert into fh_registros (coleccion, id, data, actualizado_por) values ('stock', r->>'id', v_nuevo, v_email);
    else
      v_nuevo := jsonb_set(r->'data', '{cantidad}',
                   to_jsonb(coalesce((v_actual->>'cantidad')::numeric, 0) + coalesce((r->>'delta')::numeric, 0)));
      update fh_registros set data = v_nuevo, actualizado_en = now(), actualizado_por = v_email
       where coleccion = 'stock' and id = r->>'id';
    end if;
    v_res := v_res || jsonb_build_array(jsonb_build_object('c','stock','id',r->>'id','data',v_nuevo));
  end loop;

  -- Documentos únicos (configuración, contadores): se combinan campo por campo
  for r in select * from jsonb_array_elements(coalesce(p->'docs','[]'::jsonb)) loop
    select data into v_actual from fh_registros where coleccion = '_doc' and id = r->>'id' for update;
    if v_actual is null then
      v_nuevo := r->'patch';
      insert into fh_registros (coleccion, id, data, actualizado_por) values ('_doc', r->>'id', v_nuevo, v_email);
    else
      v_nuevo := v_actual || (r->'patch');
      for k in select jsonb_array_elements_text(coalesce(r->'max_keys','[]'::jsonb)) loop
        if (r->'patch') ? k and v_actual ? k
           and jsonb_typeof(v_actual->k) = 'number' and jsonb_typeof(r->'patch'->k) = 'number' then
          v_nuevo := jsonb_set(v_nuevo, array[k], to_jsonb(greatest((v_actual->>k)::numeric, (r->'patch'->>k)::numeric)));
        end if;
      end loop;
      update fh_registros set data = v_nuevo, actualizado_en = now(), actualizado_por = v_email
       where coleccion = '_doc' and id = r->>'id';
    end if;
    v_res := v_res || jsonb_build_array(jsonb_build_object('c','_doc','id',r->>'id','data',v_nuevo));
  end loop;

  return v_res;
end $$;

revoke all on function public.fh_aplicar(jsonb), public.fh_reclamar_admin(text),
  public.fh_actualizar_mi_perfil(text, text, text), public.fh_mi_perfil(), public.fh_hay_miembros()
  from public, anon;
grant execute on function public.fh_aplicar(jsonb), public.fh_reclamar_admin(text),
  public.fh_actualizar_mi_perfil(text, text, text), public.fh_mi_perfil(), public.fh_hay_miembros(),
  public.fh_email(), public.fh_es_miembro(), public.fh_es_admin()
  to authenticated;

-- ── Tiempo real: que los cambios de uno aparezcan en el celular del otro ──
do $$
begin
  begin alter publication supabase_realtime add table public.fh_registros; exception when others then null; end;
  begin alter publication supabase_realtime add table public.fh_miembros;  exception when others then null; end;
end $$;
