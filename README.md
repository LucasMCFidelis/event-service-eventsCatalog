# 🎉 event-service · Catálogo de Eventos

Serviço de eventos (eventos, categorias, organizadores e mapa estático da localização) do projeto *Catálogo de Eventos*, construído com **Fastify** + **TypeScript** + **Prisma** (PostgreSQL).

---

## 🧩 Estratégia de teste

O EventService depende de **dois** pontos externos: o **AuthService** (valida o token e o papel do usuário em toda rota de escrita — criação, atualização e exclusão são restritas a `Admin`) e a **API do Mapbox** (geocodificação do endereço do evento, validação de que as coordenadas ficam em João Pessoa e geração da imagem do mapa estático). Em vez de testar contra esses pontos de verdade, a pipeline sobe o **EventService de verdade** — com seu próprio banco PostgreSQL descartável — e mocka só as dependências externas com **WireMock**, garantindo:

- **Isolamento**: falhas do AuthService ou da API do Mapbox (ou falta de chave/cota do Mapbox) não derrubam o CI do EventService.
- **Foco no que importa**: o que é validado é o contrato, as regras de negócio e a persistência real via Prisma/PostgreSQL — não os mocks.

Além desses, a collection de testes também usa um mock do **UserService**: os scripts de *pre-request* da collection fazem login e buscam dados do usuário diretamente nos mocks do AuthService/UserService para obter os tokens usados nas requisições. O EventService em si não chama o UserService.

Quatro repositórios sustentam essa estratégia:

| Repositório | Papel |
|---|---|
| **`event-service-eventsCatalog`** (este repo) | Serviço testado. |
| [`collectionTestApiEventService`](https://github.com/LucasMCFidelis/collectionTestApiEventService) | Collection Postman com os casos de teste deste serviço (eventos, categorias, organizadores e mapa estático). Também guarda os **mappings do WireMock que simulam o Mapbox** (`wiremock-mapbox/`) e o **mock deste EventService** para quem depende dele (ex.: o UserService). |
| [`collectionTestApiAuthService`](https://github.com/LucasMCFidelis/collectionTestApiAuthService) | Mappings do WireMock que simulam o AuthService (login / validação de token de `Admin` e `User`). |
| [`collectionTestApiUserService`](https://github.com/LucasMCFidelis/collectionTestApiUserService) | Mappings do WireMock que simulam o UserService (usado pelos scripts da collection). |

### Headers de cenário

Diferente dos outros serviços, o EventService fala com **duas** dependências mockadas na mesma requisição (ex.: criar um evento valida o token **e** consulta o Mapbox). Por isso há um header de cenário para cada uma:

| Header recebido pelo EventService | Repassado como | Para | Exemplos de cenário |
|---|---|---|---|
| `x-mock-auth-scenario` | `x-mock-scenario` | AuthService (`POST /auth/validate-token`) | `SUCCESS_VALIDATE_TOKEN_ADMIN`, `SUCCESS_VALIDATE_TOKEN_USER` |
| `x-mock-mapbox-scenario` | `x-mock-scenario` | Mapbox (geocoding e mapa estático) | `SUCCESS_MAPBOX`, `MAPBOX_OUT_OF_BOUNDS`, `MAPBOX_ADDRESS_NOT_FOUND`, `MAPBOX_GEOCODING_ERROR`, `MAPBOX_REVERSE_ERROR`, `MAPBOX_MAP_IMAGE_ERROR` |

Os headers só são repassados com `ACTIVE_MOCK="true"` — fora disso, eles são ignorados e a chamada vai para a URL real. Ou seja, não há risco de mock "vazar" para produção.

---

## ⚙️ Pipeline de CI

Workflow: [`.github/workflows/ci.yml`](.github/workflows/ci.yml) — roda em pull requests para `main` ou `develop`, e em push direto na `main`.

Toda a orquestração dos testes vive no [`docker-compose.yml`](docker-compose.yml), no profile `test`. A pipeline em si só delega ao Compose.

1. Checkout do EventService (este repo).
2. Sobe o ambiente de teste com `docker compose --profile test up -d --build --scale tests=0` (tudo, menos o runner de testes). Esse comando builda e orquestra:
   - **`db-test`**: PostgreSQL descartável (dados em `tmpfs`), usado só durante o teste, publicado na rede como `event-db`.
   - **`migrate-test`**: job descartável que roda `prisma migrate deploy` e `prisma db seed`, criando as categorias de evento padrão (Turísticos, Religiosos, Culturais, etc.) no banco de teste.
   - **`app-test`**: a imagem real do EventService (mesmo `Dockerfile` de produção, estágio `prod`), rodando com `START_SCRIPT=start:dev` e `ACTIVE_MOCK=true`, aguardando ficar *healthy* (checagem TCP na porta `8080`).
   - **`auth-service-mock`**: builda a imagem de mock direto do repositório [`collectionTestApiAuthService`](https://github.com/LucasMCFidelis/collectionTestApiAuthService) (via `docker/mock.Dockerfile`), publicando-se na rede como `auth-service`.
   - **`user-service-mock`**: builda a imagem de mock direto do repositório [`collectionTestApiUserService`](https://github.com/LucasMCFidelis/collectionTestApiUserService) (via `docker/mock.Dockerfile`), publicando-se na rede como `user-service`.
   - **`mapbox-mock`**: builda a imagem de mock do Mapbox direto do repositório [`collectionTestApiEventService`](https://github.com/LucasMCFidelis/collectionTestApiEventService) (via `docker/mock-mapbox.Dockerfile`), acessada pelo app via `MAPBOX_API_URL=http://mapbox-mock:8080`.
3. Roda os testes com `docker compose --profile test run --rm tests`: builda a imagem de execução do Newman direto do repositório [`collectionTestApiEventService`](https://github.com/LucasMCFidelis/collectionTestApiEventService) (via `docker/tests-runner.Dockerfile`) e executa a collection contra o `app-test` assim que ele fica *healthy*. O código de saída do container é o resultado do job.
4. Em caso de falha, salva os logs do Compose (`compose-test.log`) como artifact.
5. Para e remove os containers/volumes (`docker compose --profile test down -v`).
6. Publica o relatório HTML do Newman (`reports/relatorio.html`) como artifact do GitHub Actions — mesmo em caso de falha.

### Diagrama do fluxo

```
docker compose --profile test up -d --build --scale tests=0
docker compose --profile test run --rm tests

  ┌──────────────────────────┐                       ┌──────────────────────────┐
  │ migrate-test             │                       │ db-test                  │
  │ prisma migrate deploy +  │ ────────────────────> │ (Postgres descartável,   │
  │ prisma db seed           │   1. cria categorias  │ tmpfs)                   │
  │                          │      padrão           │ alias: event-db          │
  └──────────────────────────┘                       └──┬───────────────────────┘
                                                        │ 2. usado por app-test
                                                        │    (DATABASE_URL_EVENT)
                                                        ▼
┌────────────────────────┐  x-mock-auth-scenario     ┌──────────────────────────┐
│ tests (Newman)         │  x-mock-mapbox-scenario   │ app-test                 │
│ build: repo            │ ────────────────────────> │ (EventService real)      │
│ collectionTestApi-     │                           │ ACTIVE_MOCK=true         │
│ EventService           │ <──────────────────────── │ START_SCRIPT=start:dev   │
│ depends_on: app-test   │  200/201/400/401/403/     └──┬────────────────────┬──┘
│ (service_healthy)      │  404/409/500 + dados/PNG     │                    │
└──┬──────────┬──────────┘          POST /auth/         │                    │ GET /geocoding/v5/...
   │          │                     validate-token      │                    │ GET /styles/v1/.../static/...
   │ volume   │ pre-request:                            ▼                    ▼
   │          │ login + dados     ┌──────────────────────┐   ┌──────────────────────────┐
   │          └─────────────────> │ auth-service-mock    │   │ mapbox-mock              │
   │          │                   │ (WireMock)           │   │ (WireMock)               │
   │          │                   │ alias: auth-service  │   │ build: repo collection-  │
   │          │                   └──────────────────────┘   │ TestApiEventService      │
   │          │                   ┌──────────────────────┐   └──────────────────────────┘
   │          └─────────────────> │ user-service-mock    │
   ▼                              │ (WireMock)           │
┌────────────────────┐            │ alias: user-service  │
│ ./reports/         │            └──────────────────────┘
│ relatorio.html     │
└────────────────────┘
```

### O que a pipeline garante
- Build sem erros.
- Migrations do Prisma aplicadas e seed de categorias executado no banco descartável.
- Rotas de eventos (`/events`) respondendo corretamente: cadastro, listagem, busca por `id`, atualização e exclusão.
- Rotas de categorias (`/events-categories`) e organizadores (`/events-organizers`) com CRUD completo.
- Rota de mapa estático (`GET /map`) devolvendo a imagem PNG gerada pelo Mapbox (mockado).
- Geocodificação do endereço do evento e validação de que as coordenadas ficam dentro de João Pessoa, tanto no cadastro quanto na atualização.
- Autorização por papel: criação, atualização e exclusão exigem token de `Admin`; um token de `User` recebe `403` e a ausência de token recebe `401`. Leituras são públicas.
- Regras de negócio e validação de payload cobrindo, entre outros: campos vazios, só com espaços, ausentes, de tipo inválido ou fora dos limites de tamanho (título, descrição, link, preço, endereço, acessibilidade, datas de início/término), CNPJ/e-mail de organizador já cadastrados, nome de categoria já cadastrado, ids inválidos ou inexistentes e coordenadas fora de João Pessoa.
- Relatório navegável disponível como artifact, mesmo em caso de falha.

Detalhes de cada cenário de teste (eventos, categorias, organizadores e mapa) e dos mappings do Mapbox estão documentados no README do repositório [`collectionTestApiEventService`](https://github.com/LucasMCFidelis/collectionTestApiEventService).

### 🐞 Bugs conhecidos
Os bugs são registrados como [issues com a label `bug`](https://github.com/LucasMCFidelis/event-service-eventsCatalog/issues?q=is%3Aissue+is%3Aopen+label%3Abug) neste repositório e também incluídos no [projeto de bug tracking](https://github.com/users/LucasMCFidelis/projects/6), responsável por acompanhar os bugs do *Catálogo de Eventos* como um todo. O [`BUGS.md`](BUGS.md) aponta para as issues e o projeto, e traz as recomendações e o modelo para registrar um novo bug.

---

## 🚀 Reproduzindo os testes localmente

Esse ambiente é o mesmo usado na CI, orquestrado pelo [`docker-compose.yml`](docker-compose.yml) através do profile `test`. Não é necessário instalar Postgres/Newman/WireMock na máquina, nem ter uma chave do Mapbox — o Compose builda tudo (EventService real, os três mocks e o runner do Newman) a partir das imagens/contextos definidos no arquivo.

### Pré-requisitos
- Docker + Docker Compose

### 1. Clone este repositório

```bash
git clone https://github.com/LucasMCFidelis/event-service-eventsCatalog.git
cd event-service-eventsCatalog
```

### 2. (Opcional) Copie o `.env.example` para `.env`

```bash
cp .env.example .env
```

Nada aqui é obrigatório para o `docker compose --profile test`: `DATABASE_URL_EVENT`, `AUTH_SERVICE_URL_DEV`, `USER_SERVICE_URL_DEV`, `MAPBOX_API_URL` e `ACTIVE_MOCK` já vêm fixados no `docker-compose.yml` para o ambiente de teste. O Compose lê o `.env` da raiz automaticamente; conteúdo do `.env.example`:

```env
# Servidor
PORT=8084
HOST=localhost

# Banco de dados
DATABASE_URL_EVENT=postgresql://user:password@localhost:5432/event_service

# Chave de API e URL do Mapbox (opcional — só para usar o Mapbox)
MAPBOX_ACCESS_TOKEN=
MAPBOX_API_URL=http://localhost:8085

# AuthService
AUTH_SERVICE_URL_DEV=http://localhost:8082
AUTH_SERVICE_URL_PROD=

# UserService
USER_SERVICE_URL_DEV=http://localhost:8081
USER_SERVICE_URL_PROD=

# Caminho para os repositórios de teste (opcional — só para usar versões locais em vez de puxar do GitHub)
AUTH_MOCK_GIT=
USER_MOCK_GIT=
API_TESTS_GIT=

# Ativar mocks (opcional)
ACTIVE_MOCK=true
```

O `.env` só é útil para:

- **`AUTH_MOCK_GIT`** / **`USER_MOCK_GIT`** / **`MAPBOX_MOCK_GIT`** / **`API_TESTS_GIT`**: buildar os mocks/runner a partir de pastas locais em vez do GitHub (veja o passo 3).
- **`DB_NAME`** / **`DB_USER`** / **`DB_PASSWORD`**: trocar as credenciais do Postgres de teste (padrão `event_test`/`test`/`test`).
- **`PORT`** / **`HOST`** / **`DATABASE_URL_EVENT`** / **`MAPBOX_ACCESS_TOKEN`**: usados só se você rodar o serviço fora do Docker (`npm run dev`).

### 3. Suba o ambiente de teste

O **mesmo fluxo usado na CI**, em dois passos:

```bash
docker compose --profile test up -d --build --scale tests=0
docker compose --profile test run --rm tests
```

Ou, em um só comando, com o resultado da collection como código de saída:

```bash
docker compose --profile test up --build --exit-code-from tests
```

Portas expostas no host (úteis para depurar com Postman/navegador):

| Serviço | Porta |
|---|---|
| `app-test` (EventService) | `8084` — Swagger em `http://localhost:8084/docs` |
| `auth-service-mock` | `8082` |
| `user-service-mock` | `8081` |
| `mapbox-mock` | `8085` |

Para usar versões locais dos repositórios de teste em vez de puxar do GitHub (por exemplo, para testar um mapping ou um caso novo antes de dar push), defina as variáveis `*_GIT` no `.env` apontando para as pastas locais, ou passe-as inline:

```bash
AUTH_MOCK_GIT=../collectionTestApiAuthService \
USER_MOCK_GIT=../collectionTestApiUserService \
MAPBOX_MOCK_GIT=../collectionTestApiEventService \
API_TESTS_GIT=../collectionTestApiEventService \
docker compose --profile test up --build --exit-code-from tests
```

### 4. Veja o relatório

O relatório HTML do Newman é gerado em `./reports/relatorio.html` (montado como volume pelo serviço `tests`) e pode ser aberto direto no navegador.

### 5. Encerre e limpe o ambiente

```bash
docker compose --profile test down -v
```

---

## 🔑 Variáveis de ambiente relevantes para os testes

| Variável | Obrigatória | Descrição |
|---|---|---|
| `DATABASE_URL_EVENT` | ✔️ | Connection string do PostgreSQL. No modo teste, é montada automaticamente pelo `docker-compose.yml` (o valor do `.env` só vale fora do Docker). |
| `START_SCRIPT` | opcional (Docker) | `start` (padrão da imagem, `NODE_ENV=production`) ou `start:dev` (`NODE_ENV=development`, usado no modo teste). É o script do `package.json`, via `cross-env`, quem fixa o `NODE_ENV`; um `NODE_ENV` passado por fora não tem efeito. |
| `NODE_ENV` | ✔️ (fixado pelo script, não por fora) | Define o sufixo de URL usado (`_DEV`/`_PROD`). |
| `AUTH_SERVICE_URL_DEV` / `AUTH_SERVICE_URL_PROD` | ✔️ | URL do AuthService. Em teste, aponta para o WireMock (montada automaticamente). |
| `USER_SERVICE_URL_DEV` / `USER_SERVICE_URL_PROD` | opcional | URL do UserService. Em teste, aponta para o WireMock (montada automaticamente). |
| `MAPBOX_API_URL` | ✔️ | Base da API do Mapbox. Em teste, aponta para o `mapbox-mock` (montada automaticamente); em produção, `https://api.mapbox.com`. |
| `MAPBOX_ACCESS_TOKEN` | obrigatória fora do modo mock | Chave da API real do Mapbox. Não é usada pelo mock. |
| `ACTIVE_MOCK` | opcional | `"true"` habilita o repasse dos headers `x-mock-auth-scenario` e `x-mock-mapbox-scenario` (fixada como `"true"` no modo teste). |
| `AUTH_MOCK_GIT` / `USER_MOCK_GIT` / `MAPBOX_MOCK_GIT` / `API_TESTS_GIT` | opcional | Contexto de build dos mocks e do runner de testes (padrão: repositórios no GitHub, branch `main`). |
