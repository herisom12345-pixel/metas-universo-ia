# Metas Universo IA

Painel de metas do Instagram conectado ao Supabase Edge Function `instagram-insights`.

## Metas
- Semanal: +10 seguidores e 3.500 visualizações.
- Mensal: +40 seguidores e 15.000 visualizações.
- O painel consulta o status ao abrir e sincroniza a cada 15 minutos enquanto estiver aberto. As metas usam a semana de segunda a domingo e o mês do dia 1 até o último dia.
- O cron do Supabase de produção foi verificado ativo em `*/15 * * * *`.

## Arquivos
- `index.html`: aplicação web.
- `src/index.html`: cópia da origem publicada recuperada.
- `supabase/functions/instagram-insights/index.ts`: fonte recuperada diretamente da Edge Function ativa no Supabase (versão 12).
- `supabase/migrations/20261212190000_instagram_insights.sql`: estrutura mínima das tabelas da integração.
- `manifest.webmanifest`, `sw.js`, `icons/icon.svg`: PWA básico; o service worker não armazena respostas privadas da API.

## Supabase de produção
Projeto: `piewhfwladrfpbwnnpyv`.

Secrets necessários no Supabase (nunca commitar valores):
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `META_APP_SECRET`

App ID Meta: `1985108555797843`
Callback OAuth: `https://piewhfwladrfpbwnnpyv.supabase.co/functions/v1/instagram-insights`
Frontend: `https://metas-universo-ia.vercel.app`

A função já está ativa em produção. Para implantá-la manualmente com Supabase CLI:
```bash
supabase functions deploy instagram-insights --project-ref piewhfwladrfpbwnnpyv --no-verify-jwt
```

## Cron
O job de produção existente (job 1) está ativo em `*/15 * * * *`. Confira antes de criar outro:
```sql
select jobid, schedule, active from cron.job where jobid = 1;
```

## Vercel
Conecte o repositório ao projeto Vercel `metas-universo-ia` e use a raiz do repositório para servir o `index.html`. Não há chaves privadas no frontend.

## Limites de dados
O painel não inventa métricas anteriores à conexão. A disponibilidade de visualizações diárias depende do que a Meta fornece para a conta e permissões autorizadas.
