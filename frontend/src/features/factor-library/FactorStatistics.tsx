import { Card, Col, Row, Statistic } from "antd"

export function FactorStatistics({
  items,
  loading,
}: {
  items: {
    title: string
    value?: number
  }[]
  loading: boolean
}) {
  return (
    <Row gutter={[12, 12]}>
      {items.map(({ title, value }) => (
        <Col key={title} xs={12} xl={6}>
          <Card size="small">
            <Statistic title={title} value={loading ? "—" : (value ?? "—")} />
          </Card>
        </Col>
      ))}
    </Row>
  )
}
