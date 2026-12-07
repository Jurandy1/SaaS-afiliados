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
5. Abra a extensão, cole o token e navegue até uma página de produto.

## Lojas

Há captura dedicada para Mercado Livre, Amazon, Shopee, Shein, Magalu/Magazine Você e captura por seletores + JSON-LD/Open Graph para AliExpress, Terabyte, Samsung, Casas Bahia, Natura, O Boticário, Pague Menos, Época Cosméticos e Insider.

Awin e Rakuten são redes de afiliação, não páginas de produto. Nessas campanhas, capture o produto na loja anunciante e cole no painel da extensão o link gerado pela rede.

O endereço de produção Railway é `https://www.shoplytics.com.br` e está em
`panel.js` (`API_ROOT`) e no `host_permissions` do `manifest.json`.
