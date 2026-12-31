# Configuração do Monitora

Este documento explica como configurar sua própria instalação do Monitora, e a diferença entre arquivos **públicos** (versionados, servem de exemplo para qualquer pessoa) e arquivos **locais** (sua configuração real, nunca vão para o GitHub).

Para a referência completa de cada campo de `config/targets.json` e de cada variável de `.env`, veja o [`README.md`](../README.md#configuration) — este documento foca no fluxo de configuração, não repete a referência de campos.

## Configuração local

Depois de clonar o repositório, crie seus dois arquivos locais a partir dos exemplos públicos:

```bash
cp .env.example .env
cp config/targets.example.json config/targets.json
```

Edite os dois com seus valores reais (webhooks, tokens, os serviços que você quer monitorar). Nenhum dos dois vai para o Git — veja a seção seguinte.

## Arquivos versionados vs. arquivos locais

| Arquivo | Versionado? | O que é |
|---|---|---|
| `.env.example` | **Sim**, público | Lista todas as variáveis de ambiente suportadas, com valores vazios/fictícios e comentários explicando cada uma. |
| `config/targets.example.json` | **Sim**, público | Exemplo válido (contra o schema real do projeto) demonstrando os quatro tipos de target suportados (`http`, `log`, `host`, `ssl`). Todos os targets vêm desativados (`enabled: false`) — é só um modelo pra copiar e adaptar. |
| `.env` | **Não**, local | Seus segredos reais (tokens, webhooks). Já está no `.gitignore`. |
| `config/targets.json` | **Não**, local | Os serviços que você está monitorando de verdade — pode conter domínios internos, URLs específicas da sua infraestrutura, etc. Está no `.gitignore`. |

Se você clonar o repositório, só vai ver os dois arquivos `.example`/`.example.json` — `config/targets.json` e `.env` não existem até você criá-los com os comandos acima.

## Secrets

Segredos (tokens do Discord, URLs de webhook) **nunca** vão em `config/targets.json` nem em nenhum arquivo versionado. Eles só existem como variáveis de ambiente, em `.env`:

- `config/targets.json` referencia o **nome** da variável (`discordWebhookEnv`, `urlEnv`), nunca o valor.
- O valor real (a URL do webhook, por exemplo) mora só no `.env`, que nunca é commitado.

Essa separação existe justamente para que `config/targets.json` pudesse, em tese, ser compartilhado sem vazar nada — mesmo assim, ele continua fora do Git por padrão, porque os *nomes* dos seus serviços/domínios já são informação da sua instalação.

## Criando sua própria configuração

Depois de copiar `config/targets.example.json` para `config/targets.json`, edite a lista de `targets`: adicione um objeto por serviço que você quer monitorar (`type: "http"`, `"log"`, `"host"` ou `"ssl"`), removendo os exemplos que não fizerem sentido pra você e ajustando `id`, `name`, `url`/`path`/`metricsUrl` conforme o tipo. O `config/targets.example.json` já mostra a forma válida de cada tipo — use como modelo. A referência completa de cada campo (obrigatório vs. opcional, o que cada um faz) está no README, seção [`config/targets.json`](../README.md#configtargetsjson).

Alterações em `config/targets.json` são recarregadas automaticamente em tempo de execução (hot-reload): o novo arquivo é validado por completo antes de ser aplicado e, se contiver erros, a configuração anterior permanece ativa sem interromper o monitoramento. Alterações em `.env` ainda exigem reinicialização do container/processo.

## Persistência local (SQLite)

O Monitora persiste estado dos alvos, histórico de checagens, incidentes, posição de leitura de logs, baseline de CPU e fila de retentativas de alertas em um banco SQLite local:

- `MONITORA_DB_PATH`: caminho do arquivo `.db` (padrão local: `data/monitora.db`; padrão no Docker: `/app/data/monitora.db`, montado em volume nomeado `monitora_data` com permissão para o usuário `node`).
- `MONITORA_HISTORY_RETENTION_DAYS`: retenção do histórico de checagens e chaves de deduplicação em dias (padrão: `35` dias, cobrindo estatísticas de 24h, 7d e 30d com margem; incidentes resolvidos são mantidos por no mínimo 90 dias). Registros expirados são limpos automaticamente na inicialização e periodicamente a cada 6 horas.

## API HTTP e Página Pública de Status

- `HTTP_PORT`: quando definida (1–65535), habilita a API HTTP somente leitura (`/health`, `/api/status`, `/api/services/:id/latency`, `/api/incidents`) e a página pública de status (`/`). Quando vazia fora do Docker, o serviço continua headless.
- `HTTP_HOST`: interface de bind (padrão `127.0.0.1` localmente e `0.0.0.0` dentro do container Docker com publicação restrita a `127.0.0.1` no Compose).
- `HTTP_TRUST_PROXY`: defina como `true` apenas se o Monitora estiver atrás de um reverse proxy confiável (Nginx/Caddy/Traefik) para resolução do IP no rate limit.
- Campo `public` por target em `config/targets.json`: opcional (`true` por padrão para `http` e `ssl` sem `urlEnv`, `false` por padrão para `log`, `host` e alvos que usam `urlEnv`). A API pública nunca expõe URLs internas, linhas de log, erros detalhados, stack traces ou variáveis de ambiente.

## Monitoramento de Certificados SSL (`type: "ssl"`)

Alvos do tipo `"ssl"` monitoram certificados TLS de endpoints `https://` (`url` ou `urlEnv`):

- `warnDaysBeforeExpiry`: antecedência em dias (1–365, padrão `14`) para alertar antes do vencimento.
- Envia no máximo 1 alerta por dia por alvo e condição (`expiring_soon`, `expired`, `invalid`), com estado persistido no SQLite para evitar duplicação após reinicializações.
- Falhas de conexão TLS ou indisponibilidade do servidor geram `CHECK_ERROR`, diferenciando erros de verificação de problemas reais no certificado.
- A renovação/regularização do certificado dispara automaticamente um alerta `SSL_RECOVERED`.

## Telegram (Canal Opcional) e Comandos `/pause` e `/resume`

- Cada target pode configurar `discordWebhookEnv`, `telegramBotTokenEnv` + `telegramChatIdEnv`, ou ambos simultaneamente (ao menos um canal é obrigatório).
- As credenciais do Telegram (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` ou nomes customizados por target) ficam exclusivamente em variáveis de ambiente no `.env`.
- Os comandos `/pause` e `/resume` do bot do Discord permitem pausar/retomar um alvo específico ou todo o monitoramento (suspende checagens e novos alertas e persiste o estado no SQLite) e exigem a permissão **Gerenciar Servidor (`ManageGuild`)**.

## Regra de manutenção dos arquivos de exemplo

`config/targets.example.json` e `.env.example` **não são arquivos descartáveis** — são parte da API pública/contrato de configuração do projeto, no mesmo nível que o código.

**Sempre que uma nova opção de configuração for adicionada ao Monitora — um novo campo no schema de targets, uma nova variável de ambiente, um novo valor padrão — o arquivo de exemplo correspondente deve ser atualizado na mesma alteração.**

Exemplos do que exige atualizar o example junto:

- Um novo campo no schema (`src/config/schema.ts`), como um futuro `timeoutMs` com outro nome ou um novo tipo de target → atualizar `config/targets.example.json` pra demonstrá-lo.
- Uma nova variável de ambiente usada pelo código (ex.: um futuro `MONITORA_LOG_LEVEL`) → atualizar `.env.example` com a variável (vazia ou com um valor fictício) e um comentário explicando pra que serve.
- Uma mudança nos valores padrão de `defaults` → atualizar o `config/targets.example.json` pra continuar refletindo um cenário razoável.

Um teste automatizado (`tests/config-examples.test.ts`) valida que `config/targets.example.json` continua sendo aceito pelo schema real e que `.env.example` não contém nenhum segredo real — mas isso só garante que o example não está *quebrado*, não que ele está *completo* ou *atualizado*. A responsabilidade de manter os examples representativos das opções disponíveis é humana (ou do agente), não automatizada.
