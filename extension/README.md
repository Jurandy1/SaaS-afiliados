# Extensão Shopylitcs

Extensão Chrome Manifest V3 integrada ao SaaS.

## Preparação do backend

1. Aplique `sql/schema.sql` no Supabase (`npm run setup:db`).
2. Publique o backend atualizado.
3. No painel, abra **Configurações → Conexões → Extensão Shopylitcs**.
4. Gere o token e copie-o. O valor completo aparece uma única vez.

## Instalação local

1. Abra `chrome://extensions`.
2. Ative **Modo do desenvolvedor**.
3. Clique em **Carregar sem compactação**.
4. Selecione esta pasta `extension/`.
5. Abra a extensão e clique em **Gerar token e conectar**. Se você já estiver logado em
   `www.shoplytics.com.br` neste navegador, ela conecta sozinha (o `site-bridge.js` lê a
   sessão do painel e o `background.js` troca por um token próprio da extensão).
   Ainda dá para colar um token manualmente em "Prefiro colar um token".
6. Navegue até uma página de produto.

Ao clicar em **Sair** no painel, a reconexão automática fica desligada até você clicar de
novo em "Gerar token e conectar". Gerar um token novo revoga o anterior: a extensão em
outro navegador reconecta sozinha quando você abrir o Shopylitcs nele.

## Lojas

Há captura dedicada para Mercado Livre, Amazon, Shopee, Shein, Magalu/Magazine Você e captura por seletores + JSON-LD/Open Graph para AliExpress, Terabyte, Samsung, Casas Bahia, Natura, O Boticário, Pague Menos, Época Cosméticos e Insider.

### Shein — captura e link (igual ao Afiliado Inteligente)

1. Neste Chrome, entre no **painel de afiliados** Shein (`m.shein.com/br/affiliate`) com a conta aprovada.
2. Abra um **produto** em `br.shein.com` (URL com `-p-…`).
3. A extensão captura título/preço/imagem e gera o **oneLink** com os cookies `AT` + `memberId`.
4. Se não houver sessão de afiliado, usa o **KOC** cadastrado em **Lojas → Shein** no Shopylitcs.

Awin e Rakuten são redes de afiliação, não páginas de produto. Nessas campanhas, capture o produto na loja anunciante e cole no painel da extensão o link gerado pela rede.

O endereço de produção Railway é `https://www.shoplytics.com.br` e está em
`panel.js` (`API_ROOT`) e no `host_permissions` do `manifest.json`.
