import {
  CharStream,
  CommonTokenStream,
  PredictionMode,
  Token as AntlrToken,
} from 'antlr4'

import SolidityLexer from './antlr/SolidityLexer'
import SolidityParser, {
  AssemblyIdentifierOrListContext,
  AssemblyItemContext,
  ExpressionContext,
  FunctionCallContext,
  MappingKeyContext,
  PrimaryExpressionContext,
  TypeNameContext,
} from './antlr/SolidityParser'
import {
  ASTNode,
  astNodeTypes,
  ASTNodeTypeString,
  ASTVisitor,
  SourceUnit,
} from './ast-types'
import { ASTBuilder } from './ASTBuilder'
import ErrorListener from './ErrorListener'
import { buildCommentList, buildTokenList } from './tokens'
import { ParseOptions, Token, TokenizeOptions } from './types'

interface ParserErrorItem {
  message: string
  line: number
  column: number
}

type ParseResult = SourceUnit & {
  errors?: any[]
  tokens?: Token[]
}

export class ParserError extends Error {
  public errors: ParserErrorItem[]

  constructor(args: { errors: ParserErrorItem[] }) {
    super()
    const { message, line, column } = args.errors[0]
    this.message = `${message} (${line}:${column})`
    this.errors = args.errors

    if (Error.captureStackTrace !== undefined) {
      Error.captureStackTrace(this, this.constructor)
    } else {
      this.stack = new Error().stack
    }
  }
}

export function tokenize(input: string, options: TokenizeOptions = {}): any {
  const inputStream = new CharStream(input)
  const lexer = new SolidityLexer(inputStream)

  return buildTokenList(lexer.getAllTokens(), options)
}

const expressionLoop = SolidityParser._ATN.decisionToState.find(
  (state) =>
    'isPrecedenceDecision' in state &&
    state.isPrecedenceDecision === true &&
    'ruleIndex' in state &&
    state.ruleIndex === SolidityParser.RULE_expression
)?.decision
const identifierTokens = SolidityParser._ATN.nextTokens(
  SolidityParser._ATN.ruleToStartState[SolidityParser.RULE_identifier]
)
const address = SolidityParser.literalNames.indexOf("'address'")
const dot = SolidityParser.literalNames.indexOf("'.'")
const openBracket = SolidityParser.literalNames.indexOf("'['")
const openParen = SolidityParser.literalNames.indexOf("'('")
const closeParen = SolidityParser.literalNames.indexOf("')'")
const semicolon = SolidityParser.literalNames.indexOf("';'")
const assign = SolidityParser.literalNames.indexOf("':='")
const stackAssign = SolidityParser.literalNames.indexOf("'=:'")
const callPrecedence = 21
const continueExpression = 1
const endExpression = 2
const identifierPrimary = 5
const elementaryType = 1
const singleAssemblyIdentifier = 1
const assemblyExpression = 3

function tokenAfterArguments(stream: CommonTokenStream, start: number) {
  stream.fill()
  let depth = 1
  for (let i = start + 1; i < stream.tokens.length; i++) {
    const token = stream.tokens[i]
    if (token.channel !== AntlrToken.DEFAULT_CHANNEL) continue
    if (depth === 0) return token.type
    if (token.type === openParen) depth++
    if (token.type === closeParen) depth--
  }
  return AntlrToken.EOF
}

function specializePrediction(
  parser: SolidityParser,
  stream: CommonTokenStream
) {
  const simulator = parser._interp
  const predict = simulator.adaptivePredict.bind(simulator)
  simulator.adaptivePredict = (input, decision, ctx) => {
    if (
      decision === expressionLoop &&
      input.LA(1) === openParen &&
      parser.precpred(ctx, callPrecedence)
    ) {
      let parent = ctx.parentCtx
      while (parent instanceof ExpressionContext) parent = parent.parentCtx
      if (!(parent instanceof FunctionCallContext)) return continueExpression
      if (
        parent === ctx.parentCtx &&
        tokenAfterArguments(stream, stream.index) === semicolon
      ) {
        return endExpression
      }
      return predict(input, decision, ctx)
    }

    if (ctx instanceof AssemblyIdentifierOrListContext) {
      if (identifierTokens.contains(input.LA(1)) && input.LA(2) === assign) {
        return singleAssemblyIdentifier
      }
      return predict(input, decision, ctx)
    }

    if (ctx instanceof AssemblyItemContext) {
      if (identifierTokens.contains(input.LA(1)) && input.LA(2) === openParen) {
        const next = tokenAfterArguments(stream, input.LT(2).tokenIndex)
        if (
          next !== assign &&
          next !== stackAssign &&
          next !== AntlrToken.EOF
        ) {
          return assemblyExpression
        }
      }
      return predict(input, decision, ctx)
    }

    if (ctx instanceof PrimaryExpressionContext) {
      const first = input.LA(1)
      if (!identifierTokens.contains(first))
        return predict(input, decision, ctx)
      const next = input.LA(2)
      if (
        next !== dot &&
        next !== openBracket &&
        !(first === address && next === SolidityParser.PayableKeyword)
      ) {
        return identifierPrimary
      }
      if (first !== SolidityParser.Identifier)
        return predict(input, decision, ctx)
    } else if (
      (ctx instanceof TypeNameContext || ctx instanceof MappingKeyContext) &&
      ctx.getChildCount() === 0 &&
      input.LA(1) === address
    ) {
      const next = input.LA(2)
      if (next !== dot && next !== SolidityParser.PayableKeyword) {
        return elementaryType
      }
      return predict(input, decision, ctx)
    } else if (
      !(ctx instanceof ExpressionContext) ||
      ctx.getChildCount() !== 0 ||
      input.LA(1) !== openParen
    ) {
      return predict(input, decision, ctx)
    }

    const mode = simulator.predictionMode
    simulator.predictionMode = PredictionMode.SLL
    try {
      return predict(input, decision, ctx)
    } finally {
      simulator.predictionMode = mode
    }
  }
}

function parseSourceUnit(input: string, specialize: boolean) {
  const inputStream = new CharStream(input)
  const lexer = new SolidityLexer(inputStream)
  const tokenStream = new CommonTokenStream(lexer)
  const parser = new SolidityParser(tokenStream)

  const listener = new ErrorListener()
  lexer.removeErrorListeners()
  lexer.addErrorListener(listener)

  parser.removeErrorListeners()
  parser.addErrorListener(listener)
  parser.buildParseTrees = true
  if (specialize) specializePrediction(parser, tokenStream)

  const sourceUnit = parser.sourceUnit()
  return { sourceUnit, listener, tokenStream, lexer }
}

export function parse(input: string, options: ParseOptions = {}): ParseResult {
  let result = parseSourceUnit(input, true)
  if (result.listener.hasErrors()) {
    result = parseSourceUnit(input, false)
  }
  const { sourceUnit, listener, tokenStream, lexer } = result

  const astBuilder = new ASTBuilder(options)

  astBuilder.visit(sourceUnit)

  const ast: ParseResult | null = astBuilder.result

  if (ast === null) {
    throw new Error('ast should never be null')
  }

  if (options.tokens === true) {
    ast.tokens = buildTokenList(tokenStream.tokens, options)
  }

  if (options.comments === true) {
    ast.comments = buildCommentList(
      tokenStream.tokens,
      lexer.channelNames.indexOf('HIDDEN'),
      options
    )
  }

  if (listener.hasErrors()) {
    if (options.tolerant !== true) {
      throw new ParserError({ errors: listener.getErrors() })
    }
    ast.errors = listener.getErrors()
  }

  return ast
}

function _isASTNode(node: unknown): node is ASTNode {
  if (typeof node !== 'object' || node === null) {
    return false
  }

  const nodeAsASTNode = node as ASTNode

  if (
    Object.prototype.hasOwnProperty.call(nodeAsASTNode, 'type') &&
    typeof nodeAsASTNode.type === 'string'
  ) {
    return astNodeTypes.includes(nodeAsASTNode.type)
  }

  return false
}

export function visit(
  node: unknown,
  visitor: ASTVisitor,
  nodeParent?: ASTNode
): void {
  if (Array.isArray(node)) {
    node.forEach((child) => visit(child, visitor, nodeParent))
  }

  if (!_isASTNode(node)) return

  let cont = true

  if (visitor[node.type] !== undefined) {
    // TODO can we avoid this `as never`
    cont = visitor[node.type]!(node as never, nodeParent)
  }

  if (cont === false) return

  for (const prop in node) {
    if (Object.prototype.hasOwnProperty.call(node, prop)) {
      // TODO can we avoid this `as any`
      visit((node as any)[prop], visitor, node)
    }
  }

  const selector = (node.type + ':exit') as `${ASTNodeTypeString}:exit`
  if (visitor[selector] !== undefined) {
    // TODO can we avoid this `as never`
    visitor[selector](node as never, nodeParent)
  }
}
