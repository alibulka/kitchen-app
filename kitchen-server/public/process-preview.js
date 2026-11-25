/* Isolated preview of actual ItemCard components. Never writes to an API. */
function ProcessPreview() {
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState('');
  const [selected, setSelected] = React.useState('');
  const [shift, setShift] = React.useState({
    techcardId:'preview', doneFlags:{}, doneBy:{}, doneTimes:{},
    skipReasons:{}, skipTimes:{}, facts:{}, itemPackLines:{},
  });
  React.useEffect(() => {
    let active = true;
    fetch('/api/dev/process-preview').then(async response => {
      if (!response.ok) throw new Error('Тестовый просмотр доступен только в среде разработки с подготовленным файлом.');
      return response.json();
    }).then(value => {
      if (!active) return;
      setData(value);
      setSelected((value.stations.find(st => st.items.some(it => it.id === 3250)) || value.stations[0]).key);
      setShift(old => ({...old, itemPackLines:value.packLines}));
    }).catch(err => {if (active) setError(err.message);});
    return () => {active = false;};
  }, []);
  const station = data?.stations.find(st => st.key === selected);
  return e('main', {style:{maxWidth:1000, margin:'24px auto', padding:'0 16px'}},
    e('h1', {style:{fontSize:24}}, 'Техпроцесс — тестовый просмотр'),
    e('p', {style:{padding:12, background:'#fffbeb', color:'#78350f', borderRadius:8}},
      'Данные из приложенной техкарты. Подсказка открывается по кнопке «Техпроцесс». Действия здесь не сохраняются; рабочие смены и Google-таблицы не меняются.'),
    error && e('p', {role:'alert'}, error),
    !data && !error && e('p', null, 'Загрузка техкарты…'),
    data && e('div', {style:{marginBottom:18}},
      e('div', {style:{fontSize:13, marginBottom:10}}, data.filename),
      e('label', null, 'Цех / рабочее место: ',
        e('select', {value:selected, onChange:ev=>setSelected(ev.target.value), style:{maxWidth:'100%', padding:8}},
          data.stations.map(st => e('option', {key:st.key, value:st.key}, st.name))))),
    station && e('h2', {style:{fontSize:19}}, station.name),
    station && station.items.slice().sort((a,b)=>(a.id===3250?-1:b.id===3250?1:0)).map(item =>
      e(ItemCard, {key:selected+'-'+item.id, item, stationKey:selected,
        shift, onShiftChange:setShift, shopEmployees:[], hideSkip:true}))
  );
}
