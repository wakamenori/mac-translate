export default {
  meta: { name: 'yakusu' },
  rules: {
    'literal-import-path': {
      create(context) {
        return {
          ImportExpression(node) {
            // Oxlint's restricted-import rule skips template literal specifiers.
            if (node.source.type === 'TemplateLiteral')
              context.report({ node: node.source, message: 'Use a quoted import path.' })
          },
        }
      },
    },
  },
}
